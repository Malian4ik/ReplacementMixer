jest.mock("../../lib/prisma", () => ({ prisma: {
  player: { findMany: jest.fn() },
  team: { findFirst: jest.fn(), update: jest.fn(), create: jest.fn() },
  adminTournament: { updateMany: jest.fn() },
} }));
jest.mock("../../services/admin-source.service", () => ({
  adminLogin: jest.fn(), fetchParticipantList: jest.fn(), fetchTournamentTeams: jest.fn(), fetchTeamMemberNicks: jest.fn(),
}));

import { prisma } from "../../lib/prisma";
import { fetchParticipantList, fetchTournamentTeams, fetchTeamMemberNicks } from "../../services/admin-source.service";
import { importTournamentTeams, importTournamentTeamBatch } from "../../services/admin-tournament-import.service";

beforeEach(() => {
  jest.clearAllMocks();
  (fetchParticipantList as jest.Mock).mockResolvedValue(
    ["A", "B"].flatMap(team => Array.from({ length: 5 }, (_, i) => ({ nick: `${team}${i}`, team })))
  );
  (prisma.team.findFirst as jest.Mock).mockResolvedValue({ id: "existing" });
  (prisma.player.findMany as jest.Mock).mockImplementation(async ({ where }) =>
    where.nick.in.map((nick: string) => ({ id: `id-${nick}`, nick })));
});

test("an unfinished participant import cannot clear or partly rewrite team rosters", async () => {
  (prisma.player.findMany as jest.Mock).mockImplementation(async ({ where }) =>
    where.nick.in.filter((nick: string) => nick !== "B4").map((nick: string) => ({ id: `id-${nick}`, nick })));
  await expect(importTournamentTeams("35")).rejects.toThrow("B4");
  expect(prisma.team.update).not.toHaveBeenCalled();
  expect(prisma.team.create).not.toHaveBeenCalled();
  expect(prisma.adminTournament.updateMany).not.toHaveBeenCalled();
});

test("complete participant imports link all five players in each team", async () => {
  await expect(importTournamentTeams("35")).resolves.toMatchObject({ updated: 2, failed: 0 });
  expect(prisma.team.update).toHaveBeenCalledWith({ where: { id: "existing" }, data: {
    player1Id: "id-A0", player2Id: "id-A1", player3Id: "id-A2", player4Id: "id-A3", player5Id: "id-A4",
  } });
});

test("incomplete source rosters leave existing teams untouched", async () => {
  (fetchParticipantList as jest.Mock).mockResolvedValue(Array.from({ length: 4 }, (_, i) => ({ nick: `A${i}`, team: "A" })));
  await expect(importTournamentTeams("35")).rejects.toThrow("вместо 5");
  expect(prisma.team.update).not.toHaveBeenCalled();
});

test("team import resumes a later failed batch and publishes only complete rosters", async () => {
  const teams = ["A", "B", "C", "D"].map(name => ({ id: name, name, modelSlug: "team" }));
  const participants = teams.flatMap(({ name }) =>
    Array.from({ length: 5 }, (_, i) => ({ uuid: name + i, nick: name + i })));
  (fetchParticipantList as jest.Mock).mockResolvedValue(participants);
  (fetchTournamentTeams as jest.Mock).mockResolvedValue(teams);
  let fail = true;
  (fetchTeamMemberNicks as jest.Mock).mockImplementation(async (id: string) => {
    if (id === "C" && fail) throw new Error("HTTP 502");
    return participants.filter(p => p.nick.startsWith(id)).map(p => p.nick);
  });
  const run = { id: "team-run", status: "TeamImportRunning", created: 0, updated: 0, failed: 0,
    total: 4, startedAt: new Date(), errorLog: null as string | null };
  const runs = {
    findFirst: jest.fn(async () => run.errorLog ? { ...run } : null),
    create: jest.fn(async ({ data }) => Object.assign(run, data)),
    updateMany: jest.fn(async ({ data }) => { Object.assign(run, data); return { count: 1 }; }),
    update: jest.fn(async ({ data }) => Object.assign(run, data)),
  };
  const db = {
    ...prisma,
    adminTournament: { ...prisma.adminTournament, findUnique: jest.fn(async () => ({ id: "36" })) },
    adminTournamentSyncRun: runs,
  };
  Object.assign(prisma, db, { $transaction: async (operation: (tx: typeof db) => unknown) => operation(db) });

  const start = await importTournamentTeamBatch("36");
  expect(start.processed).toBe(0);
  const next = await importTournamentTeamBatch("36", { syncRunId: start.syncRunId, offset: 0 });
  expect(next.processed).toBe(2);
  await expect(importTournamentTeamBatch("36", { syncRunId: start.syncRunId, offset: 2 })).rejects.toThrow("C: HTTP 502");
  expect(prisma.team.update).not.toHaveBeenCalled();
  expect((await importTournamentTeamBatch("36")).processed).toBe(2);

  fail = false;
  await expect(importTournamentTeamBatch("36", { syncRunId: start.syncRunId, offset: 2 }))
    .resolves.toMatchObject({ total: 4, processed: 4, updated: 4, done: true });
  expect(prisma.team.update).toHaveBeenCalledTimes(4);
  expect((fetchTeamMemberNicks as jest.Mock).mock.calls.filter(([id]) => id === "A")).toHaveLength(1);
});
