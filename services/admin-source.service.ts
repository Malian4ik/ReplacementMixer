import { setTimeout as delay } from "node:timers/promises";

/**
 * Клиент для работы с Django-админкой турнира (HTML scraping).
 * Env vars:
 *   ADMIN_SOURCE_URL      — базовый URL (напр. https://admin.mixer-cup.gg)
 *   ADMIN_SOURCE_USERNAME — логин
 *   ADMIN_SOURCE_PASSWORD — пароль
 */

function cleanEnv(value: string | undefined): string {
  return (value ?? "")
    .replace(/^\uFEFF/, "")
    .trim()
    .replace(/(?:\\r|\\n)+$/g, "")
    .trim();
}

const BASE = cleanEnv(process.env.ADMIN_SOURCE_URL);
const USERNAME = cleanEnv(process.env.ADMIN_SOURCE_USERNAME);
const PASSWORD = cleanEnv(process.env.ADMIN_SOURCE_PASSWORD);

let sessionCookie: string | null = null;

const BROWSER_HEADERS = {
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
  "Accept-Language": "ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7",
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36",
};

// ─── Auth ────────────────────────────────────────────────────────────────────

export async function adminLogin(signal?: AbortSignal): Promise<void> {
  if (!BASE) throw new Error("ADMIN_SOURCE_URL not configured");

  // 1. GET login page → CSRF token + csrftoken cookie
  const loginPageRes = await fetch(`${BASE}/admin/login/`, {
    headers: BROWSER_HEADERS,
    signal,
    cache: "no-store",
  });
  const loginHtml = await loginPageRes.text();

  const csrfMatch = loginHtml.match(/name="csrfmiddlewaretoken"\s+value="([^"]+)"/);
  if (!csrfMatch) {
    const pageTitle = loginHtml.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.replace(/\s+/g, " ").trim() ?? "unknown";
    throw new Error(
      `CSRF token not found on login page (status=${loginPageRes.status}, url=${loginPageRes.url}, title=${pageTitle})`
    );
  }
  const csrfToken = csrfMatch[1];

  const setCookieHeader = loginPageRes.headers.get("set-cookie") ?? "";
  const csrfCookieMatch = setCookieHeader.match(/csrftoken=([^;]+)/);
  const csrfCookie = csrfCookieMatch?.[1] ?? "";

  // 2. POST login form — Django returns 302 with sessionid
  const loginRes = await fetch(`${BASE}/admin/login/`, {
    method: "POST",
    signal,
    headers: {
      ...BROWSER_HEADERS,
      "Content-Type": "application/x-www-form-urlencoded",
      "Referer": `${BASE}/admin/login/`,
      "Cookie": `csrftoken=${csrfCookie}`,
    },
    body: new URLSearchParams({
      csrfmiddlewaretoken: csrfToken,
      username: USERNAME,
      password: PASSWORD,
      next: "/admin/",
    }).toString(),
    redirect: "manual",
  });

  const respCookies = loginRes.headers.get("set-cookie") ?? "";
  const sessionMatch = respCookies.match(/sessionid=([^;]+)/);
  if (!sessionMatch) {
    throw new Error(`ADMIN_LOGIN_FAILED: status=${loginRes.status}, no sessionid cookie returned`);
  }

  sessionCookie = `sessionid=${sessionMatch[1]}; csrftoken=${csrfCookie}`;
}

function makeHeaders(): HeadersInit {
  const h: Record<string, string> = {
    ...BROWSER_HEADERS,
  };
  if (sessionCookie) h["Cookie"] = sessionCookie;
  return h;
}

/** Returns auth headers for the current admin session (login first if needed). */
export function getAdminHeaders(): HeadersInit {
  return makeHeaders();
}

class AdminDetailNotFound extends Error {}

/** Failed detail pages must not silently become players with zero MMR. */
async function fetchAdminDetailHtml(path: string, signal?: AbortSignal): Promise<string> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    signal?.throwIfAborted();
    try {
      const timeout = AbortSignal.timeout(20_000);
      const res = await fetch(`${BASE}${path}`, {
        headers: makeHeaders(), signal: signal ? AbortSignal.any([signal, timeout]) : timeout, cache: "no-store",
      });
      if (res.status === 404) throw new AdminDetailNotFound(`Admin detail ${path}: HTTP 404`);
      if (!res.ok) throw new Error(`Admin detail ${path}: HTTP ${res.status}`);
      const html = await res.text();
      if (/name="password"/.test(html)) throw new Error("Сессия админки завершилась");
      return html;
    } catch (error) {
      if (error instanceof AdminDetailNotFound) throw error;
      lastError = error;
      if (attempt < 2) await delay(750 * (attempt + 1), undefined, { signal });
    }
  }
  throw lastError;
}

// ─── Types ────────────────────────────────────────────────────────────────────

export interface AdminTournamentInfo {
  id: string | number;
  name: string;
  status?: string;
  startDate?: string;
  endDate?: string;
  participantCount?: number;
}

export interface AdminParticipant {
  nick: string;
  mmr?: number;
  mainRole?: number;
  flexRole?: number;
  wallet?: string;
  telegramId?: string;
  discordId?: string;
  steamAccountId?: string;
  tournamentStatus?: string;
  queuePosition?: number;
  qualifyRating?: number;
  bidSize?: number;
  balance?: number;
  team?: string;
}

export interface AdminTeamInfo {
  id: string;
  name: string;
  modelSlug?: string;
}

// ─── Tournament list ──────────────────────────────────────────────────────────

export async function fetchTournaments(signal?: AbortSignal): Promise<AdminTournamentInfo[]> {
  const res = await fetch(`${BASE}/admin/tournaments/tournament/`, { headers: makeHeaders(), signal, cache: "no-store" });
  if (!res.ok) throw new Error(`fetchTournaments failed: ${res.status}`);
  return parseTournamentList(await res.text());
}

/** Extract text from a field-{name} cell (handles plain text and <a>-wrapped text) */
function decodeHtmlEntities(value: string): string {
  const named: Record<string, string> = {
    amp: "&",
    apos: "'",
    gt: ">",
    lt: "<",
    quot: '"',
  };

  return value
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, decimal: string) => String.fromCodePoint(parseInt(decimal, 10)))
    .replace(/&(amp|apos|gt|lt|quot);/gi, (_, entity: string) => named[entity.toLowerCase()]);
}

// RegExp captures can retain the entire large admin form as a sliced string.
function detachedText(value: string | undefined): string | undefined {
  return value ? Buffer.from(value, "utf8").toString("utf8") : undefined;
}

function fieldText(row: string, fieldName: string): string {
  const cellMatch = row.match(
    new RegExp(`class="field-${fieldName}[^"]*"[^>]*>([\\s\\S]*?)<\\/(?:td|th)>`)
  );
  if (!cellMatch) return "";
  // Strip all HTML tags, collapse whitespace
  return decodeHtmlEntities(cellMatch[1].replace(/<[^>]+>/g, "")).trim().replace(/\s+/g, " ");
}

function parseTournamentList(html: string): AdminTournamentInfo[] {
  const listMatch = html.match(/id="result_list"[^>]*>([\s\S]*)/);
  if (!listMatch) return [];

  const tournaments: AdminTournamentInfo[] = [];
  for (const [, row] of [...listMatch[1].matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)]) {
    // ID from the detail page href
    const idMatch = row.match(/\/admin\/tournaments\/tournament\/(\d+)\/change\//);
    if (!idMatch) continue;

    tournaments.push({
      id: idMatch[1],
      name: fieldText(row, "name"),
      status: fieldText(row, "status") || undefined,
      startDate: fieldText(row, "start_time") || undefined,
      endDate: fieldText(row, "end_time") || undefined,
    });
  }
  return tournaments;
}

// ─── Participant list (paginated) ─────────────────────────────────────────────

interface RawListParticipant {
  nick: string;
  uuid: string;
  tournamentStatus: string;
  bidSize: number | undefined;
  balance: number | undefined;
  queuePosition: number | undefined;
  team: string | undefined;
}

async function fetchParticipantPage(
  tournamentId: string | number,
  page: number,
  signal?: AbortSignal
): Promise<{ items: RawListParticipant[]; hasMore: boolean }> {
  const url = `${BASE}/admin/tournaments/participant/?tournament__id__exact=${tournamentId}&p=${page}`;
  const res = await fetch(url, { headers: makeHeaders(), signal, cache: "no-store" });
  if (!res.ok) throw new Error(`fetchParticipants page=${page} failed: ${res.status}`);
  const html = await res.text();

  const listMatch = html.match(/id="result_list"[^>]*>([\s\S]*)/);
  if (!listMatch) return { items: [], hasMore: false };

  const items: RawListParticipant[] = [];
  for (const [, row] of [...listMatch[1].matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)]) {
    // Use the stable Django field name; the visible data-label is localized.
    const nick = fieldText(row, "nickname");
    if (!nick || nick.toLowerCase() === "nickname" || nick.toLowerCase() === "никнейм") continue;

    const uuidMatch = row.match(/\/admin\/tournaments\/participant\/([0-9a-f-]{36})\//);
    if (!uuidMatch) continue;

    // Status is field-colored_status in this Django admin theme
    const statusText = fieldText(row, "colored_status") || fieldText(row, "status");
    const queueStr = fieldText(row, "queue_position");
    const bidStr = fieldText(row, "bid_size");
    const balStr = fieldText(row, "balance");
    const teamText = fieldText(row, "team") || fieldText(row, "team_name") || fieldText(row, "team__name");

    items.push({
      nick,
      uuid: uuidMatch[1],
      tournamentStatus: statusText || "",
      bidSize: bidStr ? parseFloat(bidStr.replace(/\s/g, "").replace(",", ".")) : undefined,
      balance: balStr ? parseFloat(balStr.replace(/\s/g, "").replace(",", ".")) : undefined,
      queuePosition: queueStr && queueStr !== "-" ? parseInt(queueStr, 10) : undefined,
      team: teamText || undefined,
    });
  }

  // Next page link: Django uses ?p=N params; check if there's a link for p=(page+1)
  const nextPage = page + 1;
  const hasMore =
    new RegExp(`[?&]p=${nextPage}[&"]`).test(html) ||
    (new RegExp(`[?&]p=${nextPage}&amp;`).test(html));

  return { items, hasMore };
}

// ─── Participant detail (qualifyRating + user UUID) ───────────────────────────

interface ParticipantDetail {
  qualifyRating: number | undefined;
  userUuid: string | undefined;
  wallet: string | undefined;
  mainRole: number | undefined;
}

async function fetchParticipantDetail(uuid: string, signal?: AbortSignal): Promise<ParticipantDetail> {
  const html = await fetchAdminDetailHtml(`/admin/tournaments/participant/${uuid}/change/`, signal);

  const qrMatch = html.match(/name="qualify_rating"[^>]*value="([^"]*)"/);
  const userMatch = html.match(/href="\/admin\/users\/user\/([0-9a-f-]{36})\/change\/"/);

  // Try to find wallet on participant page
  const walletMatch =
    html.match(/name="wallet"[^>]*value="([^"]+)"/) ??
    html.match(/name="wallet_address"[^>]*value="([^"]+)"/) ??
    html.match(/name="ton_wallet"[^>]*value="([^"]+)"/) ??
    html.match(/name="crypto_wallet"[^>]*value="([^"]+)"/);

  // Extract preferred_roles from participant page (checkbox, select, or FilteredSelectMultiple)
  let roleValue: string | undefined;
  for (const m of html.matchAll(/<input[^>]*>/gi)) {
    const tag = m[0];
    if (/name="preferred_roles"/i.test(tag) && /\bchecked\b/i.test(tag)) {
      roleValue = tag.match(/value="([^"]*)"/i)?.[1];
      if (roleValue) break;
    }
  }
  if (!roleValue) {
    const selectMatch = html.match(/<select[^>]*name="preferred_roles"[^>]*>([\s\S]*?)<\/select>/i);
    if (selectMatch) {
      const optMatch =
        selectMatch[1].match(/<option[^>]*value="([^"]*)"[^>]*\bselected\b/i) ??
        selectMatch[1].match(/<option[^>]*\bselected\b[^>]*value="([^"]*)"/i);
      roleValue = optMatch?.[1];
    }
  }
  if (!roleValue) {
    const toSelectMatch = html.match(/<select[^>]*name="preferred_roles_to"[^>]*>([\s\S]*?)<\/select>/i);
    if (toSelectMatch) {
      roleValue = toSelectMatch[1].match(/<option[^>]*value="([^"]*)"/i)?.[1];
    }
  }

  const userUuid = detachedText(userMatch?.[1]);
  if (!userUuid) throw new Error(`Не найден пользователь участника ${uuid}; импорт прерван`);

  return {
    qualifyRating: qrMatch?.[1] ? parseFloat(qrMatch[1]) : undefined,
    userUuid,
    wallet: detachedText(walletMatch?.[1]?.trim()),
    mainRole: roleValue ? ROLE_MAP[roleValue] : undefined,
  };
}

// ─── User detail (mmr, role, telegram, discord) ───────────────────────────────


const ROLE_MAP: Record<string, number> = {
  CARRY: 1,
  MIDLANER: 2,
  OFFLANER: 3,
  SOFT_SUPPORT: 4,
  HARD_SUPPORT: 5,
};

interface UserDetail {
  mmr: number | undefined;
  mainRole: number | undefined;
  flexRole: number | undefined;
  telegramId: string | undefined;
  discordId: string | undefined;
  wallet: string | undefined;
  steamAccountId: string | undefined;
}

function parseSteamAccountId(html: string): string | undefined {
  // Try to find steamId64 in Steam profile URLs
  const urlMatch = html.match(/steamcommunity\.com\/profiles\/(\d{17})/i)
    ?? html.match(/store\.steampowered\.com\/profiles\/(\d{17})/i);
  if (urlMatch) {
    try {
      const id64 = BigInt(urlMatch[1]);
      const accountId = id64 - BigInt("76561197960265728");
      if (accountId > BigInt(0)) return accountId.toString();
    } catch { /* ignore */ }
  }
  // Try field with steam_id value directly
  const fieldMatch = html.match(/name="steam_id"[^>]*value="(\d+)"/)
    ?? html.match(/name="steamid"[^>]*value="(\d+)"/)
    ?? html.match(/name="steam_profile"[^>]*value="[^"]*\/(\d{17})"/);
  if (fieldMatch) {
    const raw = fieldMatch[1];
    if (raw.length === 17) {
      try {
        const accountId = BigInt(raw) - BigInt("76561197960265728");
        if (accountId > BigInt(0)) return accountId.toString();
      } catch { /* ignore */ }
    }
    if (raw.length <= 12) return raw; // already account_id
  }
  return undefined;
}

async function fetchUserDetail(userUuid: string, signal?: AbortSignal): Promise<UserDetail> {
  const html = await fetchAdminDetailHtml(`/admin/users/user/${userUuid}/change/`, signal);

  const ratingMatch = html.match(/name="rating"[^>]*value="([^"]*)"/);
  if (!ratingMatch) throw new Error(`Не загружена карточка пользователя ${userUuid}; импорт прерван`);

  // Keep the source order: the first selected role is primary, the second is flex.
  const selectedRoles: string[] = [];
  const addRole = (value: string | undefined) => {
    const role = value?.toUpperCase();
    if (role && ROLE_MAP[role] && !selectedRoles.includes(role)) selectedRoles.push(role);
  };

  // Checkbox group. The order of HTML attributes is not significant.
  for (const m of html.matchAll(/<input[^>]*>/gi)) {
    const tag = m[0];
    if (/name="preferred_roles"/i.test(tag) && /\bchecked\b/i.test(tag)) {
      addRole(tag.match(/value="([^"]*)"/i)?.[1]);
    }
  }

  // Try 2: <select name="preferred_roles"><option value="X" selected>
  if (selectedRoles.length === 0) {
    const selectMatch = html.match(/<select[^>]*name="preferred_roles"[^>]*>([\s\S]*?)<\/select>/i);
    if (selectMatch) {
      for (const option of selectMatch[1].matchAll(/<option[^>]*>/gi)) {
        if (/\bselected\b/i.test(option[0])) addRole(option[0].match(/value="([^"]*)"/i)?.[1]);
      }
    }
  }

  // Try 3: Django FilteredSelectMultiple — selected values appear in the "_to" select
  if (selectedRoles.length === 0) {
    const toSelectMatch = html.match(/<select[^>]*name="preferred_roles_to"[^>]*>([\s\S]*?)<\/select>/i);
    if (toSelectMatch) {
      for (const option of toSelectMatch[1].matchAll(/<option[^>]*>/gi)) {
        addRole(option[0].match(/value="([^"]*)"/i)?.[1]);
      }
    }
  }

  // Try 4: readonly display — <div class="field-preferred_roles">...<div class="readonly">CARRY</div>
  if (selectedRoles.length === 0) {
    const fieldBlock = html.match(/class="[^"]*field-preferred_roles[^"]*"[\s\S]{0,400}?(?:<div[^>]*class="[^"]*readonly[^"]*"[^>]*>([\s\S]*?)<\/div>|<p[^>]*>([\s\S]*?)<\/p>)/i);
    // SportPoPro renders this read-only field without a field-preferred_roles class.
    const labeledField = html.match(
      /<label\b[^>]*>\s*(?:Предпочитаемые роли|Preferred roles)\s*<\/label>[\s\S]{0,700}?<div\b[^>]*class="[^"]*\breadonly\b[^"]*"[^>]*>([^<]*)<\/div>/i,
    );
    const rawRoleText = (fieldBlock?.[1] ?? fieldBlock?.[2] ?? labeledField?.[1] ?? "")
      .replace(/<[^>]+>/g, "").toUpperCase();
    for (const token of rawRoleText.split(/[^A-Z_]+/)) addRole(token);
  }

  const telegramMatch = html.match(/name="telegram"\s+[^>]*value="([^"]*)"/);
  const discordMatch = html.match(/name="discord_id"[^>]*value="([^"]*)"/);
  const eosMatch = html.match(/name="eos_account"[^>]*value="([^"]+)"/);

  return {
    mmr: ratingMatch?.[1] ? parseInt(ratingMatch[1], 10) : undefined,
    mainRole: selectedRoles[0] ? ROLE_MAP[selectedRoles[0]] : undefined,
    flexRole: selectedRoles[1] ? ROLE_MAP[selectedRoles[1]] : undefined,
    telegramId: detachedText(telegramMatch?.[1]?.trim()),
    discordId: detachedText(discordMatch?.[1]?.trim()),
    wallet: detachedText(eosMatch?.[1]?.trim()),
    steamAccountId: parseSteamAccountId(html),
  };
}

// ─── Concurrent batch helper ──────────────────────────────────────────────────

async function batchMap<T, R>(
  items: T[],
  batchSize: number,
  fn: (item: T) => Promise<R>
): Promise<(R | null)[]> {
  const results: (R | null)[] = new Array(items.length).fill(null);
  for (let i = 0; i < items.length; i += batchSize) {
    const batch = items.slice(i, i + batchSize);
    const settled = await Promise.allSettled(batch.map(fn));
    for (let j = 0; j < settled.length; j++) {
      const s = settled[j];
      if (s.status === "rejected") throw s.reason;
      results[i + j] = s.value;
    }
  }
  return results;
}

// ─── Main export ──────────────────────────────────────────────────────────────

/** Read only the participant list, including team and participant ID when available. */
export async function fetchParticipantList(
  tournamentId: string | number,
  signal?: AbortSignal
): Promise<RawListParticipant[]> {
  const rawList: RawListParticipant[] = [];
  let page = 1;
  while (true) {
    const { items, hasMore } = await fetchParticipantPage(tournamentId, page, signal);
    rawList.push(...items);
    if (!hasMore || page >= 50) break;
    page++;
  }
  return rawList;
}

/** Получить всех участников турнира с полными данными */
export async function fetchAllParticipants(
  tournamentId: string | number
): Promise<AdminParticipant[]> {
  return fetchParticipantProfiles(await fetchParticipantList(tournamentId));
}

export async function fetchParticipantProfiles(
  rawList: RawListParticipant[],
  signal?: AbortSignal
): Promise<AdminParticipant[]> {
  // Limit concurrent large admin forms to avoid overloading the source.
  const details = await batchMap(rawList, 2, (p) => fetchParticipantDetail(p.uuid, signal));

  // 3. Fetch user details (mmr, role, telegram, discord).
  const userUuids = details.map((d) => d?.userUuid ?? null);
  const uniqueUuids = [...new Set(userUuids.filter(Boolean) as string[])];
  const userDetailMap = new Map<string, UserDetail>();

  const userDetails = await batchMap(uniqueUuids, 2, (uuid) => fetchUserDetail(uuid, signal));
  for (let i = 0; i < uniqueUuids.length; i++) {
    const ud = userDetails[i];
    if (ud) userDetailMap.set(uniqueUuids[i], ud);
  }

  // 4. Merge everything
  return rawList.map((raw, i) => {
    const detail = details[i];
    const userUuid = detail?.userUuid;
    const user = userUuid ? userDetailMap.get(userUuid) : undefined;
    if (!user) throw new Error(`${raw.nick}: профиль не загружен, обе роли не проверены`);
    const mmr = user?.mmr ?? detail?.qualifyRating;
    const mainRole = user?.mainRole ?? detail?.mainRole;
    if (!mmr || !mainRole || mainRole < 1 || mainRole > 5) {
      throw new Error(`${raw.nick}: не подтверждены MMR или роль; импорт прерван без записи неполных данных`);
    }

    return {
      nick: raw.nick,
      tournamentStatus: raw.tournamentStatus || undefined,
      bidSize: raw.bidSize,
      balance: raw.balance,
      queuePosition: raw.queuePosition,
      qualifyRating: detail?.qualifyRating,
      mmr,
      mainRole,
      flexRole: user?.flexRole,
      telegramId: user?.telegramId,
      discordId: user?.discordId,
      wallet: user?.wallet || detail?.wallet,
      steamAccountId: user?.steamAccountId,
      team: raw.team,
    };
  });
}

// ─── Participant UUID→nick map (for team member resolution) ──────────────────

/** Build a uuid→nick map from participant list pages (no detail fetches). */
export async function buildParticipantUuidNickMap(
  tournamentId: string | number
): Promise<Map<string, string>> {
  const participants = await fetchParticipantList(tournamentId);
  return new Map(participants.map(({ uuid, nick }) => [uuid, nick]));
}

// ─── Participant statuses (lightweight — list pages only, no detail fetches) ──

/** Returns nick + tournamentStatus for every participant in a tournament.
 *  Much faster than fetchAllParticipants — only reads list pages. */
export async function fetchParticipantStatuses(
  tournamentId: string | number
): Promise<{ nick: string; tournamentStatus: string }[]> {
  const result: { nick: string; tournamentStatus: string }[] = [];
  let page = 1;
  while (true) {
    const { items, hasMore } = await fetchParticipantPage(tournamentId, page);
    result.push(...items.map((p) => ({ nick: p.nick, tournamentStatus: p.tournamentStatus })));
    if (!hasMore || page >= 50) break;
    page++;
  }
  return result;
}

// ─── Waiting list (Bid participants ordered by queue position) ────────────────

/** Returns nick + queuePosition for all "Bid" status participants, sorted by queue position. */
export async function fetchWaitingList(
  tournamentId: string | number
): Promise<{ nick: string; queuePosition: number | null }[]> {
  const all: RawListParticipant[] = [];
  let page = 1;
  while (true) {
    const { items, hasMore } = await fetchParticipantPage(tournamentId, page);
    all.push(...items);
    if (!hasMore || page >= 50) break;
    page++;
  }
  return all
    .filter(p => /bid/i.test(p.tournamentStatus ?? ""))
    .sort((a, b) => (a.queuePosition ?? 999999) - (b.queuePosition ?? 999999))
    .map(p => ({ nick: p.nick, queuePosition: p.queuePosition ?? null }));
}

// ─── Team list ────────────────────────────────────────────────────────────────

// Known URL patterns for team model in Django admin (tried in order)
const TEAM_URL_CANDIDATES = [
  "tournaments/team",           // confirmed URL
  "tournaments/tournamentteam",
  "tournament/team",
  "teams/team",
];

/** Read team pages filtered by the selected Django tournament ID. */
export async function fetchTournamentTeams(
  tournamentId: string | number,
  signal?: AbortSignal
): Promise<AdminTeamInfo[]> {
  for (const path of TEAM_URL_CANDIDATES) {
    const modelSlug = path.split("/").pop()!;
    const teams: AdminTeamInfo[] = [];
    const query = new URLSearchParams({ tournament__id__exact: String(tournamentId) });

    for (let page = 1; page <= 20; page++) {
      if (page > 1) query.set("p", String(page));
      const res = await fetch(`${BASE}/admin/${path}/?${query}`, { headers: makeHeaders(), signal, cache: "no-store" });
      if (!res.ok) {
        if (page > 1) throw new Error(`Не удалось загрузить страницу команд ${page}: ${res.status}`);
        break;
      }

      const html = await res.text();
      teams.push(...parseTeamList(html, modelSlug));
      const nextPage = new RegExp(`[?&]p=${page + 1}[&"]`);
      if (!nextPage.test(html)) break;
    }

    if (teams.length > 0) return teams;
  }
  return [];
}

// Matches both numeric IDs and UUIDs in Django admin URLs
const ADMIN_ID_RE = /\/admin\/[^/]+\/[^/]+\/([0-9a-f-]{8,}|\d+)\/change\//;

function parseTeamList(html: string, modelSlug: string): AdminTeamInfo[] {
  const listMatch = html.match(/id="result_list"[^>]*>([\s\S]*)/);
  if (!listMatch) return [];

  const HEADER_LABELS = new Set(["name of the team", "название", "name", "команда"]);

  const teams: AdminTeamInfo[] = [];
  let idx = 0;
  for (const [, row] of [...listMatch[1].matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)]) {
    // Team name comes from field-name cell (confirmed by probe)
    const name = fieldText(row, "name") || fieldText(row, "title") || fieldText(row, "team_name");
    if (!name) continue;
    // Skip column-header rows
    if (HEADER_LABELS.has(name.toLowerCase())) continue;

    // Try to get ID from a change link (may not exist if Django admin has no list_display_links)
    const slugPattern = new RegExp(`/admin/[^/]+/${modelSlug}/([0-9a-f-]{8,}|\\d+)/change/`);
    const idMatch = row.match(slugPattern) ?? row.match(ADMIN_ID_RE);
    // Use extracted ID or fall back to an index (members won't be fetched but name will be saved)
    const id = idMatch?.[1] ?? `__idx_${idx++}`;

    teams.push({ id, name, modelSlug });
  }
  return teams;
}

/** Scrape member nicks from a team's detail page.
 *  Tries two methods:
 *  1. Inline text "Участник {nick} in «...»" (Russian Django admin inline)
 *  2. Participant UUID links resolved via uuidToNick map */
export async function fetchTeamMemberNicks(
  teamId: string,
  uuidToNick: Map<string, string>,
  modelSlug = "team",
  signal?: AbortSignal,
): Promise<string[]> {
  const models = new Set([modelSlug, "tournamentteam", "team"]);
  let html: string | undefined;
  for (const model of models) {
    try {
      html = await fetchAdminDetailHtml(`/admin/tournaments/${model}/${teamId}/change/`, signal);
      break;
    } catch (error) {
      if (!(error instanceof AdminDetailNotFound)) throw error;
    }
  }
  if (!html) throw new Error("Карточка команды не найдена в админке");

  const inlineIds = [...html.matchAll(/<input[^>]*\bname="qualification_participants-\d+-id"[^>]*>/gi)]
    .map(([tag]) => tag.match(/\bvalue="([0-9a-f-]{36})"/i)?.[1])
    .filter((id): id is string => Boolean(id));
  if (inlineIds.length) {
    const names = inlineIds.map((id) => uuidToNick.get(id));
    if (names.every((name): name is string => Boolean(name))) return names;
  }

  const nicks: string[] = [];
  const seen = new Set<string>();

  // Method 1: inline Russian text "Участник {nick} in «…»"
  for (const [, rawNick] of html.matchAll(/Участник\s+([^<]+?)\s+in\s+«/g)) {
    const nick = decodeHtmlEntities(rawNick);
    if (!seen.has(nick)) { seen.add(nick); nicks.push(nick); }
  }

  // Method 2: participant UUID href links → resolve via map
  for (const [, uuid] of html.matchAll(/\/admin\/tournaments\/participant\/([0-9a-f-]{36})\//g)) {
    if (seen.has(uuid)) continue;
    seen.add(uuid);
    const nick = uuidToNick.get(uuid);
    if (nick && !seen.has(nick)) {
      seen.add(nick);
      nicks.push(nick);
    }
  }
  return nicks;
}

// ─── Match schedule ───────────────────────────────────────────────────────────

export interface AdminMatchInfo {
  id?: string;  // Django game UUID (from change link)
  round: number;
  homeTeam: string;
  awayTeam: string;
  scheduledAt: Date | null;
  endsAt: Date | null;
  adminStatus?: string;
}

function parseRoundNumber(s: string): number {
  if (!s) return 0;
  const m = s.match(/\d+/);
  return m ? parseInt(m[0], 10) : 0;
}

const EN_MONTHS: Record<string, number> = {
  January: 0, February: 1, March: 2, April: 3, May: 4, June: 5,
  July: 6, August: 7, September: 8, October: 9, November: 10, December: 11,
};

const RU_MONTHS: Record<string, number> = {
  января: 0, февраля: 1, марта: 2, апреля: 3, мая: 4, июня: 5,
  июля: 6, августа: 7, сентября: 8, октября: 9, ноября: 10, декабря: 11,
};

/** Parse a datetime string from Django admin display (multiple formats). */
function parseAdminDateTime(s: string): Date | null {
  if (!s || s === "-" || s.trim() === "") return null;
  s = s.trim().replace(/\s+/g, " ");

  // ISO-like: "2026-05-01 18:00:00" or "2026-05-01T18:00:00"
  let d = new Date(s.replace(" ", "T"));
  if (!isNaN(d.getTime())) return d;

  // English Django format: "May 1, 2026, 2 p.m." or "May 1, 2026, 2:30 p.m."
  // Admin timezone is MSK (UTC+3), so subtract 3h when storing as UTC
  const en = s.match(/(\w+)\s+(\d+),\s*(\d{4}),?\s+([\d]+)(?::(\d+))?\s*(a\.m\.|p\.m\.)/i);
  if (en) {
    const month = EN_MONTHS[en[1]];
    if (month !== undefined) {
      const day = parseInt(en[2]);
      const year = parseInt(en[3]);
      let hour = parseInt(en[4]);
      const min = parseInt(en[5] ?? "0");
      const isPM = en[6].toLowerCase().startsWith("p");
      if (isPM && hour !== 12) hour += 12;
      if (!isPM && hour === 12) hour = 0;
      // Store as UTC: MSK is UTC+3, so subtract 3 hours
      d = new Date(Date.UTC(year, month, day, hour - 3, min));
      if (!isNaN(d.getTime())) return d;
    }
  }

  // Russian Django format: "17 октября 2026 г. 10:30"
  const ruText = s.match(/(\d{1,2})\s+([а-яё]+)\s+(\d{4})\s*г?\.?\s+(\d{1,2}):(\d{2})/i);
  if (ruText) {
    const month = RU_MONTHS[ruText[2].toLowerCase()];
    if (month !== undefined) {
      const day = parseInt(ruText[1], 10);
      const year = parseInt(ruText[3], 10);
      const hour = parseInt(ruText[4], 10);
      const min = parseInt(ruText[5], 10);
      d = new Date(Date.UTC(year, month, day, hour - 3, min));
      if (!isNaN(d.getTime())) return d;
    }
  }

  // Russian format: "01.05.2026 18:00" or "01.05.2026, 18:00"
  const ru = s.match(/(\d{2})\.(\d{2})\.(\d{4})[,\s]+(\d{2}):(\d{2})/);
  if (ru) {
    const [, dd, mm, yyyy, hh, mmin] = ru;
    d = new Date(`${yyyy}-${mm}-${dd}T${hh}:${mmin}:00`);
    if (!isNaN(d.getTime())) return d;
  }

  return null;
}

async function fetchMatchPage(
  _tournamentId: string | number,
  page: number,
  baseUrl: string
): Promise<{ items: AdminMatchInfo[]; hasMore: boolean }> {
  const sep = baseUrl.includes("?") ? "&" : "?";
  const url = page === 1 ? baseUrl : `${baseUrl}${sep}p=${page}`;
  const res = await fetch(url, { headers: makeHeaders() });
  if (!res.ok) return { items: [], hasMore: false };
  const html = await res.text();

  const listMatch = html.match(/id="result_list"[^>]*>([\s\S]*)/);
  if (!listMatch) return { items: [], hasMore: false };

  const items: AdminMatchInfo[] = [];
  for (const [, row] of [...listMatch[1].matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)]) {
    // Round number — try common field names
    const roundStr =
      fieldText(row, "round") ||
      fieldText(row, "round__number") ||
      fieldText(row, "round_number") ||
      fieldText(row, "tour");
    const round = parseRoundNumber(roundStr);

    // Home team — confirmed: field-team_1_name; also try legacy names
    const homeTeam =
      fieldText(row, "team_1_name") ||
      fieldText(row, "home_team") ||
      fieldText(row, "home_team__name") ||
      fieldText(row, "team1") ||
      fieldText(row, "team1__name") ||
      fieldText(row, "home");

    // Away team — confirmed: field-team_2_name
    const awayTeam =
      fieldText(row, "team_2_name") ||
      fieldText(row, "away_team") ||
      fieldText(row, "away_team__name") ||
      fieldText(row, "team2") ||
      fieldText(row, "team2__name") ||
      fieldText(row, "away");

    // Start time — confirmed: field-planned_time
    const startStr =
      fieldText(row, "planned_time") ||
      fieldText(row, "start_time") ||
      fieldText(row, "scheduled_at") ||
      fieldText(row, "begin_time") ||
      fieldText(row, "start");

    // End time
    const endStr =
      fieldText(row, "end_time") ||
      fieldText(row, "ends_at") ||
      fieldText(row, "finish_time") ||
      fieldText(row, "end");

    if (!homeTeam && !awayTeam) continue; // skip header/empty rows

    const adminStatus = fieldText(row, "status") || fieldText(row, "colored_status") || "";

    // Extract game UUID — confirmed source: field-match_id cell (probe showed uuidsOnPage from this field)
    const matchIdText = fieldText(row, "match_id").trim();
    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const matchIdUuid = UUID_RE.test(matchIdText) ? matchIdText : undefined;
    // Fallback: change link or any UUID in href within the row
    const linkUuid = row.match(/\/admin\/tournaments\/game\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\//)?.[1];
    const id = matchIdUuid ?? linkUuid;

    items.push({
      id,
      round,
      homeTeam,
      awayTeam,
      scheduledAt: parseAdminDateTime(startStr),
      endsAt: parseAdminDateTime(endStr),
      adminStatus,
    });
  }

  const nextPage = page + 1;
  const hasMore =
    new RegExp(`[?&]p=${nextPage}[&"]`).test(html) ||
    new RegExp(`[?&]p=${nextPage}&amp;`).test(html);

  return { items, hasMore };
}

const SCHEDULE_URL_CANDIDATES = [
  `${BASE}/admin/tournaments/game/`,      // confirmed URL
  `${BASE}/admin/tournaments/match/`,
  `${BASE}/admin/tournaments/matchup/`,
  `${BASE}/admin/tournaments/round/`,
  `${BASE}/admin/tournaments/schedule/`,
];

/** Discover schedule/match model URL from the Django admin home page. */
async function discoverScheduleUrl(): Promise<string | null> {
  const res = await fetch(`${BASE}/admin/`, { headers: makeHeaders() });
  if (!res.ok) return null;
  const html = await res.text();
  const linkRe = /<a\s+href="(\/admin\/[^"]+\/)"[^>]*>([^<]*)<\/a>/gi;
  for (const [, href, label] of html.matchAll(linkRe)) {
    const lo = label.toLowerCase();
    const hlo = href.toLowerCase();
    if (
      lo.includes("матч") || lo.includes("match") || lo.includes("расписан") ||
      lo.includes("schedule") || lo.includes("игр") || lo.includes("game") ||
      hlo.includes("match") || hlo.includes("game") || hlo.includes("schedule")
    ) {
      return `${BASE}${href}`;
    }
  }
  return null;
}

async function fetchAllMatchPages(
  tournamentId: string | number,
  baseUrl: string,
  qs: string,
): Promise<AdminMatchInfo[]> {
  const all: AdminMatchInfo[] = [];
  let page = 1;
  while (true) {
    const sep = qs ? (qs.includes("?") ? "&" : "?") : "?";
    const url = page === 1
      ? (qs ? `${baseUrl}${qs}` : baseUrl)
      : `${baseUrl}${qs}${qs ? "&" : "?"}p=${page}`;
    const res = await fetch(url, { headers: makeHeaders() });
    if (!res.ok) break;
    const html = await res.text();
    const listMatch = html.match(/id="result_list"[^>]*>([\s\S]*)/);
    if (!listMatch) break;
    const items: AdminMatchInfo[] = [];
    for (const [, row] of [...listMatch[1].matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)]) {
      const roundStr = fieldText(row, "round") || fieldText(row, "round__number") || fieldText(row, "round_number") || fieldText(row, "tour");
      const homeTeam = fieldText(row, "team_1_name") || fieldText(row, "home_team") || fieldText(row, "home_team__name") || fieldText(row, "team1") || fieldText(row, "team1__name") || fieldText(row, "home");
      const awayTeam = fieldText(row, "team_2_name") || fieldText(row, "away_team") || fieldText(row, "away_team__name") || fieldText(row, "team2") || fieldText(row, "team2__name") || fieldText(row, "away");
      if (!homeTeam && !awayTeam) continue;
      const startStr = fieldText(row, "planned_time") || fieldText(row, "start_time") || fieldText(row, "scheduled_at") || fieldText(row, "begin_time") || fieldText(row, "start");
      const endStr = fieldText(row, "end_time") || fieldText(row, "ends_at") || fieldText(row, "finish_time") || fieldText(row, "end");
      const adminStatus = fieldText(row, "status") || fieldText(row, "colored_status") || "";
      items.push({ round: parseRoundNumber(roundStr), homeTeam, awayTeam, scheduledAt: parseAdminDateTime(startStr), endsAt: parseAdminDateTime(endStr), adminStatus });
    }
    all.push(...items);
    const nextPage = page + 1;
    const hasMore = new RegExp(`[?&]p=${nextPage}[&"]`).test(html) || new RegExp(`[?&]p=${nextPage}&amp;`).test(html);
    if (!hasMore || page >= 100) break;
    page++;
  }
  return all;
}

/** Fetch all match schedule rows for a tournament.
 *  Uses ONLY the confirmed-working filter `tournament__id__exact` on the game URL.
 *  Invalid Django filters are silently ignored (return ALL matches) — so we must NOT
 *  try unrecognised filter names, and we must NOT fall back to unfiltered mode. */
export async function fetchTournamentScheduleData(
  tournamentId: string | number
): Promise<AdminMatchInfo[]> {
  // Try the confirmed game URL first, then other candidates.
  // Skip discoverScheduleUrl() — it picks up gameteam/ before game/.
  const knownGameUrl = `${BASE}/admin/tournaments/game/`;
  const orderedCandidates = [
    knownGameUrl,
    ...SCHEDULE_URL_CANDIDATES.filter(u => u !== knownGameUrl),
  ];

  for (const baseUrl of orderedCandidates) {
    const filteredBase = `${baseUrl}?tournament__id__exact=${tournamentId}`;
    const filtered: AdminMatchInfo[] = [];
    let page = 1;
    while (true) {
      const { items, hasMore } = await fetchMatchPage(tournamentId, page, filteredBase);
      filtered.push(...items);
      if (!hasMore || page >= 100) break;
      page++;
    }
    // Only accept result if it contains actual team names — otherwise it's the wrong URL
    if (filtered.some(m => m.homeTeam || m.awayTeam)) return filtered;
  }

  // Never fall back to unfiltered — that returns cross-tournament matches.
  console.warn("[fetchTournamentScheduleData] no filtered results found for tournament", tournamentId);
  return [];
}

/** Extract href attribute value from a field-{name} cell */
function fieldHref(row: string, fieldName: string): string {
  const cellMatch = row.match(
    new RegExp(`class="field-${fieldName}[^"]*"[^>]*>[\\s\\S]*?<a\\s+href="([^"]+)"`)
  );
  return cellMatch?.[1] ?? "";
}

/**
 * Fetch per-player match counts directly from gameuserstats admin page.
 * Each row in gameuserstats = one player in one game.
 *
 * The field-game cell shows truncated text "Game {8-char-prefix}-…" (no link/href).
 * gamePrefixMap maps the 8-char prefix to the full game UUID so we can match
 * gameuserstats rows against the set of completed tournament game UUIDs.
 */
export async function fetchPlayerGameCounts(
  _tournamentId: string | number,
  validGameIds?: Set<string>,
  gamePrefixMap?: Map<string, string>,
): Promise<{
  byNick: Map<string, number>;
  byParticipantUuid: Map<string, number>;
}> {
  const statsBase = `${BASE}/admin/tournaments/gameuserstats/`;
  const byNick = new Map<string, number>();
  const byParticipantUuid = new Map<string, number>();

  if (!validGameIds || validGameIds.size === 0 || !gamePrefixMap || gamePrefixMap.size === 0) {
    console.log("[fetchPlayerGameCounts] no game UUID data, team-based fallback will be used");
    return { byNick, byParticipantUuid };
  }

  console.log(`[fetchPlayerGameCounts] fetching gameuserstats, matching ${validGameIds.size} game UUIDs by 8-char prefix`);
  let page = 1;
  let totalRows = 0;
  let matchedRows = 0;

  while (page <= 500) {
    const url = page === 1 ? statsBase : `${statsBase}?p=${page}`;
    const res = await fetch(url, { headers: makeHeaders() });
    if (!res.ok) break;
    const html = await res.text();

    const listMatch = html.match(/id="result_list"[^>]*>([\s\S]*)/);
    if (!listMatch) break;

    let rowsOnPage = 0;
    for (const [, row] of [...listMatch[1].matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)]) {
      if (!row.includes('class="field-')) continue;
      rowsOnPage++;

      // field-game shows "Game {8-char-prefix}-…" — no href available
      const gameText = fieldText(row, "game");
      const prefixMatch = gameText.match(/Game ([0-9a-f]{8})-/i);
      const prefix = prefixMatch?.[1];
      const gameUuid = prefix ? gamePrefixMap.get(prefix) : undefined;
      if (!gameUuid || !validGameIds.has(gameUuid)) continue;

      matchedRows++;

      // Try participant UUID from any href in the row
      const uuidMatch = row.match(/\/admin\/tournaments\/participant\/([0-9a-f-]{36})\//);
      if (uuidMatch) {
        byParticipantUuid.set(uuidMatch[1], (byParticipantUuid.get(uuidMatch[1]) ?? 0) + 1);
        continue;
      }
      // field-user contains plain nick text
      const nick = fieldText(row, "user");
      if (nick && nick !== "-" && nick.length > 0) {
        byNick.set(nick, (byNick.get(nick) ?? 0) + 1);
      }
    }

    totalRows += rowsOnPage;
    if (rowsOnPage === 0 && page > 1) break;

    const hasMore =
      new RegExp(`[?&]p=${page + 1}[&"]`).test(html) ||
      new RegExp(`[?&]p=${page + 1}&amp;`).test(html);
    if (!hasMore) break;
    page++;
  }

  console.log(`[fetchPlayerGameCounts] scanned ${totalRows} rows, matched ${matchedRows}, nicks=${byNick.size}, uuids=${byParticipantUuid.size}`);
  if (byNick.size > 0 || byParticipantUuid.size > 0) return { byNick, byParticipantUuid };

  console.log("[fetchPlayerGameCounts] 0 matches found, team-based fallback will be used");
  return { byNick: new Map(), byParticipantUuid: new Map() };
}

// ─── Captain Draft ─────────────────────────────────────────────────────────────

export interface DraftTeamData {
  name: string;
  captain: { nick: string; queuePosition: number | null } | null;
  players: { nick: string; rating: number | null; isCaptain: boolean }[];
}

export interface DraftState {
  tournamentName: string;
  pickChoiceCount: number;
  teams: DraftTeamData[];
  pool: { nick: string; rating: number | null; queuePosition: number | null }[];
  currentTeamName: string | null;
  totalPicked: number;
  totalPool: number;
}

export async function fetchDraftState(
  tournamentId: string | number
): Promise<DraftState | null> {
  // Tournament metadata
  let tournamentName = `Турнир ${tournamentId}`;
  let pickChoiceCount = 8;
  try {
    const tRes = await fetch(
      `${BASE}/admin/tournaments/tournament/${tournamentId}/change/`,
      { headers: makeHeaders() }
    );
    if (tRes.ok) {
      const html = await tRes.text();
      const nm = html.match(/id="id_name"[^>]*value="([^"]*)"/);
      if (nm) tournamentName = nm[1];
      const pm = html.match(/name="captain_pick_choice_count"[^>]*value="([^"]*)"/);
      if (pm && pm[1]) pickChoiceCount = parseInt(pm[1], 10) || 8;
    }
  } catch { /* ignore */ }

  // All participants (list pages)
  const rawList: RawListParticipant[] = [];
  let page = 1;
  while (true) {
    const { items, hasMore } = await fetchParticipantPage(tournamentId, page);
    rawList.push(...items);
    if (!hasMore || page >= 50) break;
    page++;
  }

  // Detail pages for qualify_rating + is_captain
  const details = await batchMap(rawList, 8, async (p) => {
    const res = await fetch(
      `${BASE}/admin/tournaments/participant/${p.uuid}/change/`,
      { headers: makeHeaders() }
    );
    if (!res.ok) return { rating: null, isCaptain: false };
    const html = await res.text();
    const qr = html.match(/name="qualify_rating"[^>]*value="([^"]*)"/);
    const isCaptain =
      /name="is_captain"[^>]*\bchecked\b/i.test(html) ||
      /\bchecked\b[^>]*name="is_captain"/i.test(html) ||
      /id="id_is_captain"[^>]*\bchecked\b/i.test(html) ||
      /\bchecked\b[^>]*id="id_is_captain"/i.test(html);
    return {
      rating: qr?.[1] ? parseFloat(qr[1]) : null,
      isCaptain,
    };
  });

  // Merge
  const all = rawList.map((raw, i) => ({
    nick: raw.nick,
    tournamentStatus: raw.tournamentStatus,
    team: raw.team ?? null,
    queuePosition: raw.queuePosition ?? null,
    rating: details[i]?.rating ?? null,
    isCaptain: details[i]?.isCaptain ?? false,
  }));

  const activePlayers = all.filter(p => /active/i.test(p.tournamentStatus));
  const bidPlayers = all.filter(p => /bid/i.test(p.tournamentStatus));

  // Group active players by team name
  const teamMap = new Map<string, typeof all>();
  for (const p of activePlayers) {
    const key = p.team ?? "Без команды";
    if (!teamMap.has(key)) teamMap.set(key, []);
    teamMap.get(key)!.push(p);
  }

  const teams: DraftTeamData[] = [];
  for (const [name, members] of teamMap.entries()) {
    const cap = members.find(m => m.isCaptain) ?? null;
    teams.push({
      name,
      captain: cap ? { nick: cap.nick, queuePosition: cap.queuePosition } : null,
      players: members.map(m => ({ nick: m.nick, rating: m.rating, isCaptain: m.isCaptain })),
    });
  }

  // Sort teams by captain queue_position, then name
  teams.sort((a, b) => {
    const aq = a.captain?.queuePosition ?? 9999;
    const bq = b.captain?.queuePosition ?? 9999;
    return aq !== bq ? aq - bq : a.name.localeCompare(b.name);
  });

  // Pool sorted by queue_position
  const pool = bidPlayers
    .sort((a, b) => (a.queuePosition ?? 9999) - (b.queuePosition ?? 9999))
    .map(p => ({ nick: p.nick, rating: p.rating, queuePosition: p.queuePosition }));

  // Current picker: fewest players → lowest captain queue_position
  const incomplete = teams.filter(t => t.players.length < pickChoiceCount);
  let currentTeamName: string | null = null;
  if (incomplete.length > 0) {
    incomplete.sort((a, b) => {
      if (a.players.length !== b.players.length) return a.players.length - b.players.length;
      return (a.captain?.queuePosition ?? 9999) - (b.captain?.queuePosition ?? 9999);
    });
    currentTeamName = incomplete[0].name;
  }

  return {
    tournamentName,
    pickChoiceCount,
    teams,
    pool,
    currentTeamName,
    totalPicked: activePlayers.length,
    totalPool: bidPlayers.length,
  };
}
