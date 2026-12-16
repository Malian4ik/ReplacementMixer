jest.mock("@/lib/prisma", () => ({ prisma: { $transaction: jest.fn() } }));
jest.mock("@/services/admin-source.service", () => ({
  adminLogin: jest.fn(),
  fetchWaitingList: jest.fn(),
}));
jest.mock("@/services/match-stats.service", () => ({ recalculateMatchStats: jest.fn() }));

import { prisma } from "@/lib/prisma";
import { fetchWaitingList } from "@/services/admin-source.service";
import { syncPoolFromAdminWaitingList } from "@/services/admin-tournament-import.service";
import { orderPoolEntries } from "@/lib/pool-order";

function entry(id: string, playerId: string, source: string, position: number | null, joined = 10) {
  return { id, playerId, source, adminQueuePosition: position, joinTime: new Date(joined), createdAt: new Date(0), status: "Active" };
}

function database(entries: ReturnType<typeof entry>[]) {
  const tx = {
    adminTournament: { findUnique: jest.fn(async () => ({ id: "tournament" })) },
    adminTournamentSyncRun: { findFirst: jest.fn(async (): Promise<{ status: string } | null> => ({ status: "Completed" })) },
    player: { findMany: jest.fn(async () => [
      { id: "a", nick: "A", mmr: 6000, mainRole: 1, isActiveInDatabase: true },
      { id: "b", nick: "B", mmr: 6500, mainRole: 2, isActiveInDatabase: true },
    ]) },
    substitutionPoolEntry: {
      findMany: jest.fn(async () => entries.filter(e => e.status === "Active")),
      update: jest.fn(async ({ where, data }) => Object.assign(entries.find(e => e.id === where.id)!, data)),
      create: jest.fn(async ({ data }) => {
        const created = { id: "new", ...data };
        entries.push(created);
        return created;
      }),
      updateMany: jest.fn(async ({ where }) => {
        for (const e of entries) {
          if (e.status === "Active" && !where.id.notIn.includes(e.id)) e.status = "Inactive";
        }
      }),
    },
  };
  (prisma.$transaction as jest.Mock).mockImplementation(async callback => callback(tx));
  (fetchWaitingList as jest.Mock).mockResolvedValue([{ nick: "A", queuePosition: 2 }, { nick: "B", queuePosition: 1 }]);
  return tx;
}

beforeEach(() => jest.clearAllMocks());

test("sync replaces returned and manual priorities with the admin order and is idempotent", async () => {
  const entries = [entry("a", "a", "returned", null), entry("b", "b", "manual_add", null)];
  database(entries);
  expect(await syncPoolFromAdminWaitingList("34")).toMatchObject({ added: 0, updated: 2, notFound: 0 });
  expect(orderPoolEntries(entries).map(e => e.playerId)).toEqual(["b", "a"]);
  expect(entries.every(e => e.source === "admin_queue" && e.joinTime.getTime() === e.createdAt.getTime())).toBe(true);
  expect(await syncPoolFromAdminWaitingList("34")).toMatchObject({ added: 0, updated: 0 });
});

test("sync deactivates obsolete entries and duplicates while retaining one entry per player", async () => {
  const entries = [entry("a", "a", "returned", null), entry("duplicate", "a", "admin_queue", 2, 0), entry("b", "b", "admin_queue", 1, 0), entry("old", "old", "returned", null)];
  database(entries);
  await syncPoolFromAdminWaitingList("34");
  expect(entries.filter(e => e.status === "Active").map(e => e.id).sort()).toEqual(["a", "b"]);
  expect(entries.find(e => e.id === "old")!.status).toBe("Inactive");
});

test("new entries receive a consistent imported timestamp and source position", async () => {
  const entries = [entry("a", "a", "admin_queue", 2, 0)];
  const tx = database(entries);
  expect(await syncPoolFromAdminWaitingList("34")).toMatchObject({ added: 1, updated: 0 });
  const created = tx.substitutionPoolEntry.create.mock.calls[0][0].data;
  expect(created.joinTime).toEqual(created.createdAt);
  expect(created.adminQueuePosition).toBe(1);
  expect(orderPoolEntries(entries).map(e => e.playerId)).toEqual(["b", "a"]);
});

test("an empty source leaves the existing pool intact", async () => {
  const tx = database([entry("a", "a", "returned", null)]);
  (fetchWaitingList as jest.Mock).mockResolvedValue([]);
  await expect(syncPoolFromAdminWaitingList("34")).rejects.toThrow("Источник вернул пустой список ожидания");
  expect(tx.substitutionPoolEntry.updateMany).not.toHaveBeenCalled();
});

test("a running participant import leaves the existing replacement queue unchanged", async () => {
  const tx = database([entry("old", "old", "admin_queue", 1)]);
  tx.adminTournamentSyncRun.findFirst.mockResolvedValue({ status: "Running" });
  await expect(syncPoolFromAdminWaitingList("36")).rejects.toThrow("Дождитесь завершения импорта");
  expect(tx.substitutionPoolEntry.updateMany).not.toHaveBeenCalled();
});

test("an incomplete player list cannot replace the current queue", async () => {
  const tx = database([entry("old", "old", "admin_queue", 1)]);
  tx.player.findMany.mockResolvedValue([{ id: "a", nick: "A", mmr: 6000, mainRole: 1, isActiveInDatabase: true }]);
  await expect(syncPoolFromAdminWaitingList("36")).rejects.toThrow("Для части очереди нет данных");
  expect(tx.substitutionPoolEntry.updateMany).not.toHaveBeenCalled();
});
