jest.mock("../../lib/prisma", () => ({ prisma: {
  player: { findMany: jest.fn() },
  team: { findFirst: jest.fn(), update: jest.fn(), create: jest.fn() },
  adminTournament: { updateMany: jest.fn() },
} }));
jest.mock("../../services/admin-source.service", () => ({
  adminLogin: jest.fn(), fetchParticipantList: jest.fn(),
}));

import { prisma } from "../../lib/prisma";
import { fetchParticipantList } from "../../services/admin-source.service";
import { importTournamentTeams } from "../../services/admin-tournament-import.service";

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
