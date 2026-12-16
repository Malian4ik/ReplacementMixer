/**
 * Fetches the currently active tournament match.
 *
 * Primary source: admin.mixer-cup.gg HTML scraping.
 * Fallback: local TournamentMatch table with status = "Active".
 *
 * Results are cached briefly to avoid duplicate admin requests from the UI.
 */

import { adminLogin, fetchTournamentScheduleData, getAdminHeaders, type AdminMatchInfo } from "./admin-source.service";
import { prisma } from "@/lib/prisma";
import { orderPoolEntries, uniquePoolPlayers } from "@/lib/pool-order";

const BASE = (process.env.ADMIN_SOURCE_URL ?? "")
  .replace(/^\uFEFF/, "")
  .trim()
  .replace(/(?:\\r|\\n)+$/g, "")
  .trim();

// ── Types ──────────────────────────────────────────────────────────────────────

export interface ActiveGamePlayer {
  id: string;
  nick: string;
  role: number;
  flexRole: number | null;
  mmr: number;
  discordId: string | null;
  wallet: string | null;
}

export interface ActiveGameTeam {
  id: string;
  name: string;
  avgMmr: number;
  players: (ActiveGamePlayer | null)[];
}

export interface QueueEntry {
  playerId: string;
  nick: string;
  position: number;
}

export interface ActiveGame {
  id: string;
  round: number;
  slot: number;
  homeTeam: ActiveGameTeam;
  awayTeam: ActiveGameTeam;
  substituteQueue: QueueEntry[];
  upcoming?: boolean;
}

// ── In-memory cache ────────────────────────────────────────────────────────────

const CACHE_TTL_MS = 5 * 1000;
let cacheData: ActiveGame | null = null;
let cacheFetchedAt = 0;
let cachedTournament: string | null = null;

function cacheValid(tournamentId: string | null): boolean {
  return cachedTournament === tournamentId && Date.now() - cacheFetchedAt < CACHE_TTL_MS;
}

export function invalidateActiveGameCache(): void {
  cacheFetchedAt = 0;
}

// ── HTML helpers ───────────────────────────────────────────────────────────────

function extractField(row: string, fieldName: string): string {
  const m = row.match(
    new RegExp(`class="field-${fieldName}[^"]*"[^>]*>([\\s\\S]*?)<\\/(?:td|th)>`)
  );
  if (!m) return "";
  return m[1].replace(/<[^>]+>/g, "").trim().replace(/\s+/g, " ");
}

// ── Admin scraping ─────────────────────────────────────────────────────────────

interface RawGame {
  id: string;
  round: number;
  slot: number;
  homeTeamName: string;
  awayTeamName: string;
  upcoming?: boolean;
}

function parseRowToGame(row: string): RawGame | null {
  // Match both numeric IDs and UUID-style IDs
  const idMatch = row.match(/\/admin\/tournaments\/game\/([\w-]+)\/change\//);
  if (!idMatch) return null;
  const homeTeamName =
    extractField(row, "team_1_name") ||
    extractField(row, "home_team") ||
    extractField(row, "home");
  const awayTeamName =
    extractField(row, "team_2_name") ||
    extractField(row, "away_team") ||
    extractField(row, "away");
  if (!homeTeamName || !awayTeamName) return null;
  return {
    id: idMatch[1],
    round: parseInt(extractField(row, "round"), 10) || 0,
    slot: parseInt(extractField(row, "slot"), 10) || 0,
    homeTeamName,
    awayTeamName,
  };
}

function isAdminStatusActive(row: string): boolean {
  const status =
    extractField(row, "colored_status") ||
    extractField(row, "status") ||
    extractField(row, "get_status_display") || "";
  // Match both Latin ("active", "live") and Cyrillic ("Активный", "Идёт")
  return /^(?:active|live|in[ -]progress|активный|ид[её]т)$/iu.test(status);
}

async function fetchRawGameFromAdmin(tournamentId: string | null): Promise<RawGame | null> {
  const signal = AbortSignal.timeout(25_000);
  await adminLogin(signal);

  const url = new URL("/admin/tournaments/game/", BASE);
  url.searchParams.set("status__exact", "ACTIVE");
  if (tournamentId) url.searchParams.set("tournament__id__exact", tournamentId);
  const res = await fetch(url, { headers: getAdminHeaders(), cache: "no-store", signal });
  if (!res.ok) throw new Error(`Active match source unavailable: HTTP ${res.status}`);

  const html = await res.text();
  if (/name="password"/.test(html)) throw new Error("Active match source unavailable");
  const list = html.match(/<table\b[^>]*id="result_list"[^>]*>([\s\S]*?)<\/table>/i);
  if (list) {
    for (const [, row] of list[1].matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
      if (!isAdminStatusActive(row)) continue;
      const game = parseRowToGame(row);
      if (!game) throw new Error("Active match row could not be read");
      return game;
    }
    return null;
  }
  if (/id="changelist-form"/.test(html)) return null;
  throw new Error("Active match source unavailable");
}

function isCompletedStatus(status: string | undefined): boolean {
  return /complete|completed|finished|closed|заверш|окончен|отмен/i.test(status ?? "");
}

export function pickNextScheduledGame(
  games: AdminMatchInfo[],
  now = new Date()
): AdminMatchInfo | null {
  const nowMs = now.getTime();
  const delayedMatchLookbackMs = 4 * 60 * 60 * 1000;
  return games
    .filter((game) => {
      if (!game.id || !game.homeTeam || !game.awayTeam || !game.scheduledAt) return false;
      return (
        game.scheduledAt.getTime() >= nowMs - delayedMatchLookbackMs &&
        !isCompletedStatus(game.adminStatus)
      );
    })
    .sort((left, right) => left.scheduledAt!.getTime() - right.scheduledAt!.getTime())[0] ?? null;
}

async function fetchNextRawGameFromAdmin(tournamentId: string | null): Promise<RawGame | null> {
  if (!tournamentId) return null;

  const next = pickNextScheduledGame(await fetchTournamentScheduleData(tournamentId));
  if (!next?.id) return null;

  return {
    id: next.id,
    round: next.round,
    slot: 0,
    homeTeamName: next.homeTeam,
    awayTeamName: next.awayTeam,
    upcoming: true,
  };
}

// ── DB fallback ────────────────────────────────────────────────────────────────

async function fetchRawGameFromDB(): Promise<RawGame | null> {
  const now = new Date();
  // Priority: explicitly marked "Live", then time-based live (within window and Scheduled)
  const match = await prisma.tournamentMatch.findFirst({
    where: {
      OR: [
        { status: "Live", endsAt: { gte: now } },
        { status: "Active", endsAt: { gte: now } },
        {
          status: "Scheduled",
          scheduledAt: { lte: now },
          endsAt: { gte: now },
        },
      ],
    },
    orderBy: { scheduledAt: "asc" },
  });
  if (!match) return null;

  return {
    id: String(match.id),
    round: match.round,
    slot: match.slot,
    homeTeamName: match.homeTeam,
    awayTeamName: match.awayTeam,
  };
}

// ── Team enrichment (look up team + players in Prisma) ────────────────────────

function normalizeTeamName(name: string): string {
  return name.normalize("NFKC").toLocaleLowerCase("ru-RU").replace(/[\s_-]+/g, "");
}

async function buildTeam(teamName: string): Promise<ActiveGameTeam | null> {
  let team = await prisma.team.findFirst({
    where: { name: teamName },
  });

  if (!team) {
    const normalizedName = normalizeTeamName(teamName);
    const teams = await prisma.team.findMany();
    team = teams.find((candidate) => normalizeTeamName(candidate.name) === normalizedName) ?? null;
  }

  if (!team) return null;

  const slotIds = [
    team.player1Id,
    team.player2Id,
    team.player3Id,
    team.player4Id,
    team.player5Id,
  ];
  const nonNull = slotIds.filter((id): id is string => !!id);

  const players =
    nonNull.length > 0
      ? await prisma.player.findMany({
          where: { id: { in: nonNull } },
          select: { id: true, nick: true, mainRole: true, flexRole: true, discordId: true, mmr: true, wallet: true },
        })
      : [];

  const playerMap = new Map(players.map((p) => [p.id, p]));

  const slots: (ActiveGamePlayer | null)[] = slotIds.map((id) => {
    if (!id) return null;
    const p = playerMap.get(id);
    if (!p) return null;
    return { id: p.id, nick: p.nick, role: p.mainRole, flexRole: p.flexRole ?? null, discordId: p.discordId ?? null, mmr: p.mmr, wallet: p.wallet ?? null };
  });

  const nonNullSlots = slots.filter((p): p is ActiveGamePlayer => !!p);
  const avgMmr = nonNullSlots.length > 0
    ? Math.round(nonNullSlots.reduce((s, p) => s + p.mmr, 0) / nonNullSlots.length)
    : 0;

  return { id: team.id, name: team.name, players: slots, avgMmr };
}

// ── Substitute queue (from reserve pool, ordered by joinTime) ──────────────────

async function fetchSubstituteQueue(): Promise<QueueEntry[]> {
  const entries = await prisma.substitutionPoolEntry.findMany({
    where: {
      status: "Active",
      player: { isDisqualified: false, isActiveInDatabase: true },
    },
    include: { player: { select: { id: true, nick: true } } },
    orderBy: { joinTime: "asc" },
  });

  return uniquePoolPlayers(orderPoolEntries(entries)).slice(0, 100).map((e, i) => ({
    playerId: e.playerId,
    nick: e.player.nick,
    position: i + 1,
  }));
}

// ── Public API ─────────────────────────────────────────────────────────────────

export async function fetchActiveGame(): Promise<ActiveGame | null> {
  const selected = BASE
    ? await prisma.adminTournament.findFirst({
        where: { isActive: true },
        orderBy: { updatedAt: "desc" },
        select: { externalId: true },
      })
    : null;
  const tournamentId = selected?.externalId ?? null;
  if (cacheValid(tournamentId)) return cacheData;

  let raw: RawGame | null = null;

  if (BASE) {
    try {
      raw = await fetchRawGameFromAdmin(tournamentId);
      if (!raw) raw = await fetchNextRawGameFromAdmin(tournamentId);
    } catch (err) {
      console.error("[active-match] admin scraping failed:", err);
      throw err;
    }
  }

  // When the admin source is configured it is authoritative. Returning no
  // match is safer than showing a stale/future local record as active.
  if (!raw && !BASE) {
    try {
      raw = await fetchRawGameFromDB();
    } catch (err) {
      console.error("[active-match] DB fallback failed:", err);
    }
  }

  if (!raw) {
    cacheData = null;
    cachedTournament = tournamentId;
    cacheFetchedAt = Date.now();
    return null;
  }

  const [homeTeam, awayTeam, substituteQueue] = await Promise.all([
    buildTeam(raw.homeTeamName),
    buildTeam(raw.awayTeamName),
    fetchSubstituteQueue(),
  ]);

  if (!homeTeam || !awayTeam) {
    // A missing roster is an incomplete response, not an ended match.
    throw new Error("Active match roster unavailable");
  }

  cacheData = { id: raw.id, round: raw.round, slot: raw.slot, homeTeam, awayTeam, substituteQueue, upcoming: raw.upcoming };
  cachedTournament = tournamentId;
  cacheFetchedAt = Date.now();
  return cacheData;
}
