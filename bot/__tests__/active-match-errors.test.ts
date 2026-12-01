jest.mock("../../services/admin-source.service", () => ({
  adminLogin: jest.fn(),
  getAdminHeaders: jest.fn(() => ({})),
  fetchTournamentScheduleData: jest.fn(),
}));
jest.mock("@/lib/prisma", () => ({
  prisma: {
    adminTournament: { findFirst: jest.fn() },
    team: { findFirst: jest.fn(), findMany: jest.fn() },
    player: { findMany: jest.fn() },
    substitutionPoolEntry: { findMany: jest.fn() },
  },
}));

describe("active match source failures", () => {
  const originalFetch = global.fetch;
  const originalBase = process.env.ADMIN_SOURCE_URL;

  beforeEach(() => {
    jest.resetModules();
    jest.clearAllMocks();
    process.env.ADMIN_SOURCE_URL = "https://admin.example.test";
    jest.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    global.fetch = originalFetch;
    if (originalBase === undefined) delete process.env.ADMIN_SOURCE_URL;
    else process.env.ADMIN_SOURCE_URL = originalBase;
    jest.restoreAllMocks();
  });

  it("rejects authentication failures instead of reporting no match", async () => {
    const source = await import("../../services/admin-source.service");
    jest.mocked(source.adminLogin).mockRejectedValue(new Error("login unavailable"));
    const { fetchActiveGame } = await import("../../services/active-match.service");
    await expect(fetchActiveGame()).rejects.toThrow("login unavailable");
  });

  it("rejects unreadable admin responses instead of clearing the match", async () => {
    const source = await import("../../services/admin-source.service");
    jest.mocked(source.adminLogin).mockResolvedValue();
    global.fetch = jest.fn().mockResolvedValue({ ok: true, text: async () => "<form>Login</form>" });
    const { fetchActiveGame } = await import("../../services/active-match.service");
    await expect(fetchActiveGame()).rejects.toThrow("Active match source unavailable");
  });

  it("returns null for an authoritative empty list with no upcoming match", async () => {
    const source = await import("../../services/admin-source.service");
    jest.mocked(source.adminLogin).mockResolvedValue();
    const { prisma } = await import("@/lib/prisma");
    jest.mocked(prisma.adminTournament.findFirst).mockResolvedValue(null);
    global.fetch = jest.fn().mockResolvedValue({ ok: true, text: async () => '<table id="result_list"></table>' });
    const { fetchActiveGame } = await import("../../services/active-match.service");
    await expect(fetchActiveGame()).resolves.toBeNull();
  });
});
