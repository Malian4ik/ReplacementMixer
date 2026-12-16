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

  it("reads the live game only from the selected tournament and returns its rosters", async () => {
    const source = await import("../../services/admin-source.service");
    jest.mocked(source.adminLogin).mockResolvedValue();
    const { prisma } = await import("@/lib/prisma");
    (prisma.adminTournament.findFirst as jest.Mock).mockResolvedValue({ externalId: "36" });
    (prisma.team.findFirst as jest.Mock).mockImplementation(async ({ where }) => ({
      id: where.name, name: where.name, player1Id: where.name,
    }));
    (prisma.player.findMany as jest.Mock).mockImplementation(async ({ where }) =>
      where.id.in.map((id: string) => ({ id, nick: id, mainRole: 1, flexRole: 4, mmr: 6400 })));
    (prisma.substitutionPoolEntry.findMany as jest.Mock).mockResolvedValue([]);
    const html = '<table id="result_list"><tr class="data-row"><td class="field-status">Активный</td>'
      + '<td class="field-planned_time"><a href="/admin/tournaments/game/match-1/change/">Time</a></td>'
      + '<td class="field-team_1_name">Team ca</td><td class="field-team_2_name">Team tv/maloydotos</td></tr></table>';
    global.fetch = jest.fn().mockResolvedValue(new Response(html));
    const { fetchActiveGame } = await import("../../services/active-match.service");
    await expect(fetchActiveGame()).resolves.toMatchObject({
      id: "match-1", homeTeam: { name: "Team ca" }, awayTeam: { name: "Team tv/maloydotos" },
    });
    const url = (global.fetch as jest.Mock).mock.calls[0][0] as URL;
    expect(url.searchParams.get("tournament__id__exact")).toBe("36");
    expect(url.searchParams.get("status__exact")).toBe("ACTIVE");
  });
});
