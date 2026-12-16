jest.mock("@/lib/prisma", () => ({ prisma: {} }));
jest.mock("@/services/admin-source.service", () => ({
  adminLogin: jest.fn(),
  fetchTournaments: jest.fn(),
  fetchParticipantList: jest.fn(),
  fetchParticipantProfiles: jest.fn(),
}));
jest.mock("@/services/match-stats.service", () => ({ recalculateMatchStats: jest.fn() }));

import { prisma } from "@/lib/prisma";
import { fetchParticipantList, fetchParticipantProfiles, fetchTournaments } from "@/services/admin-source.service";
import { importTournamentParticipants } from "@/services/admin-tournament-import.service";

test("imports a 191-player field in bounded batches and resumes without duplicating writes", async () => {
  const players = new Map<string, { id: string; nick: string; mmr: number; mainRole: number; flexRole: number | null }>();
  const tournament = { id: "tournament-36", externalId: "36", name: "PARI Mixer Cup #9" };
  const run = { id: "run-36", tournamentId: tournament.id, tournament, startedAt: new Date(),
    status: "Running", created: 0, updated: 0, failed: 0, total: 0, errorLog: null as string | null };
  const rows = Array.from({ length: 191 }, (_, i) => ({ uuid: String(i).padStart(3, "0"), nick: "player-" + i }));
  const profiles = jest.mocked(fetchParticipantProfiles);
  jest.mocked(fetchParticipantList).mockImplementation(async () => [...rows] as Awaited<ReturnType<typeof fetchParticipantList>>);
  jest.mocked(fetchTournaments).mockResolvedValue([{ id: "36", name: tournament.name }]);
  profiles.mockImplementation(async batch => batch.map(row => ({
    ...row, mmr: 6000 + Number(row.uuid), mainRole: 2, flexRole: row.uuid === "000" ? undefined : 4,
  })));

  const db = {
    adminTournament: { upsert: jest.fn().mockResolvedValue(tournament), update: jest.fn() },
    adminTournamentSyncRun: {
      findFirst: jest.fn(async ({ where }) => where.id || run.total ? { ...run } : null),
      updateMany: jest.fn(async ({ where }) => ({ count: Number(where.id === run.id && where.created === run.created) })),
      create: jest.fn(async ({ data }) => Object.assign(run, data)),
      update: jest.fn(async ({ data }) => {
        run.created += data.created.increment;
        run.updated += data.updated.increment;
        if (data.status) Object.assign(run, { status: data.status, errorLog: data.errorLog });
        return { ...run };
      }),
    },
    player: {
      findUnique: jest.fn(async ({ where }) => players.get(where.nick) ?? null),
      create: jest.fn(async ({ data }) => {
        const player = { id: data.nick, ...data };
        players.set(data.nick, player);
        return player;
      }),
    },
    playerTournamentParticipation: { upsert: jest.fn() },
  };
  Object.assign(prisma, db, { $transaction: async (operation: (tx: typeof db) => unknown) => operation(db) });

  let progress = await importTournamentParticipants("36");
  expect(progress).toMatchObject({ total: 191, processed: 0 });
  const first = { syncRunId: progress.syncRunId, offset: 0 };
  progress = await importTournamentParticipants("36", first);
  expect(progress.processed).toBe(8);
  profiles.mockRejectedValueOnce(new Error("Temporary upstream error"));
  await expect(importTournamentParticipants("36", { ...first, offset: 8 })).rejects.toThrow("Temporary upstream error");
  expect(players.size).toBe(8);
  expect((await importTournamentParticipants("36")).processed).toBe(8);
  expect((await importTournamentParticipants("36", first)).processed).toBe(8);

  while (!progress.done) {
    progress = await importTournamentParticipants("36", { syncRunId: progress.syncRunId, offset: progress.processed });
  }

  expect(progress).toMatchObject({ total: 191, processed: 191, created: 191, failed: 0, done: true });
  expect(db.playerTournamentParticipation.upsert).toHaveBeenCalledTimes(191);
  expect(profiles.mock.calls.every(([batch]) => batch.length <= 8)).toBe(true);
  expect(players.get("player-0")).toMatchObject({ mmr: 6000, mainRole: 2, flexRole: null });
  expect(players.get("player-190")).toMatchObject({ mmr: 6190, mainRole: 2, flexRole: 4 });
});
