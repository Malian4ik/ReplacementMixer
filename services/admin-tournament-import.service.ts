import { createHash } from "node:crypto";
import { prisma } from "@/lib/prisma";
import type { Prisma } from "@/app/generated/prisma/client";
import { orderPoolEntries, uniquePoolPlayers } from "@/lib/pool-order";
import { recalculateMatchStats } from "./match-stats.service";
import {
  adminLogin,
  fetchTournaments,
  fetchAllParticipants,
  fetchParticipantStatuses,
  fetchWaitingList,
  fetchParticipantList,
  fetchParticipantProfiles,
  fetchTournamentTeams,
  fetchTeamMemberNicks,
  fetchTournamentScheduleData,
  type AdminTournamentInfo,
  type AdminParticipant,
} from "./admin-source.service";

export async function getOrFetchTournamentList(): Promise<AdminTournamentInfo[]> {
  await adminLogin();
  return fetchTournaments();
}

export interface ImportResult {
  syncRunId: string;
  created: number;
  updated: number;
  failed: number;
  total: number;
  errors: string[];
}

const PARTICIPANT_BATCH_SIZE = 8;
const IMPORT_MAX_AGE_MS = 60 * 60 * 1000;

export interface ParticipantImportProgress extends ImportResult {
  processed: number;
  done: boolean;
}

function importProgress(run: {
  id: string; status: string; created: number; updated: number; failed: number; total: number; errorLog: string | null;
}): ParticipantImportProgress {
  return {
    syncRunId: run.id,
    created: run.created,
    updated: run.updated,
    failed: run.failed,
    total: run.total,
    processed: run.created + run.updated + run.failed,
    done: run.status === "Completed",
    errors: run.status === "Failed" && run.errorLog ? [run.errorLog] : [],
  };
}

export async function importTournamentParticipants(
  externalTournamentId: string,
  continuation?: { syncRunId: string; offset: number },
): Promise<ParticipantImportProgress> {
  // Keep each upstream request sequence well inside the hosting limit.
  const signal = AbortSignal.timeout(100_000);

  const previous = continuation
    ? await prisma.adminTournamentSyncRun.findFirst({
        where: { id: continuation.syncRunId, tournament: { externalId: externalTournamentId } },
        include: { tournament: true },
      })
    : null;

  if (continuation) {
    if (!previous || !["Running", "Completed"].includes(previous.status)) {
      throw new Error("Запуск импорта недоступен. Начните импорт снова.");
    }
    const progress = importProgress(previous);
    if (progress.done || continuation.offset < progress.processed) return progress;
    if (continuation.offset !== progress.processed) throw new Error("Неверная позиция импорта.");
    if (Date.now() - previous.startedAt.getTime() >= IMPORT_MAX_AGE_MS) {
      throw new Error("Запуск импорта устарел. Начните импорт снова.");
    }
  }

  await adminLogin(signal);
  const rawList = (await fetchParticipantList(externalTournamentId, signal))
    .sort((a, b) => a.uuid.localeCompare(b.uuid));
  if (!rawList.length) throw new Error("Админка вернула пустой список участников.");
  if (new Set(rawList.map((p) => p.uuid)).size !== rawList.length ||
      new Set(rawList.map((p) => p.nick)).size !== rawList.length) {
    throw new Error("В списке турнира повторяются участники. Обновите список и повторите импорт.");
  }
  const sourceNicks = new Set(rawList.map((participant) => participant.nick));
  const fingerprint = createHash("sha256")
    .update(JSON.stringify(rawList.map((p) => [p.uuid, p.nick])))
    .digest("hex");

  if (!previous) {
    const tournamentInfo = (await fetchTournaments(signal)).find(
      (t) => String(t.id) === externalTournamentId,
    );
    if (!tournamentInfo) throw new Error("Турнир не найден в админке.");
    const parseDate = (value?: string) => {
      const date = value ? new Date(value) : null;
      return date && Number.isFinite(date.getTime()) ? date : null;
    };
    const run = await prisma.$transaction(async (tx) => {
      const tournament = await tx.adminTournament.upsert({
        where: { externalId: externalTournamentId },
        create: {
          externalId: externalTournamentId,
          name: tournamentInfo.name,
          status: tournamentInfo.status,
          startDate: parseDate(tournamentInfo.startDate),
          endDate: parseDate(tournamentInfo.endDate),
        },
        update: { name: tournamentInfo.name, status: tournamentInfo.status },
      });
      const current = await tx.adminTournamentSyncRun.findFirst({
        where: {
          tournamentId: tournament.id,
          status: "Running",
          total: rawList.length,
          errorLog: fingerprint,
          startedAt: { gt: new Date(Date.now() - IMPORT_MAX_AGE_MS) },
        },
        orderBy: { startedAt: "desc" },
      });
      if (current) return current;
      await tx.adminTournamentSyncRun.updateMany({
        where: { tournamentId: tournament.id, status: "Running" },
        data: { status: "Failed", finishedAt: new Date(), errorLog: "Начат новый импорт участников." },
      });
      return tx.adminTournamentSyncRun.create({
        // Store the list fingerprint until completion so retries can verify the same participant list.
        data: { tournamentId: tournament.id, total: rawList.length, errorLog: fingerprint },
      });
    });
    return importProgress(run);
  }

  if (previous.total !== rawList.length || previous.errorLog !== fingerprint) {
    throw new Error("Список участников изменился. Нажмите «Импортировать» для нового запуска.");
  }
  const offset = importProgress(previous).processed;
  const participants = await fetchParticipantProfiles(rawList.slice(offset, offset + PARTICIPANT_BATCH_SIZE), signal);

  return prisma.$transaction(async (tx) => {
    const claimed = await tx.adminTournamentSyncRun.updateMany({
      where: { id: previous.id, status: "Running", created: previous.created, updated: previous.updated },
      data: { updated: { increment: 0 } },
    });
    if (claimed.count === 0) {
      const latest = await tx.adminTournamentSyncRun.findUniqueOrThrow({ where: { id: previous.id } });
      if (latest.status === "Failed") throw new Error("Запуск заменён новым импортом.");
      return importProgress(latest);
    }

    let created = 0;
    let updated = 0;
    for (const participant of participants) {
      const byNick = await tx.player.findUnique({ where: { nick: participant.nick } });
      const discordOwner = participant.discordId
        ? await tx.player.findUnique({ where: { discordId: participant.discordId } })
        : null;
      const byDiscordParticipation = discordOwner
        ? await tx.playerTournamentParticipation.findUnique({
            where: { playerId_tournamentId: { playerId: discordOwner.id, tournamentId: previous.tournamentId } },
          })
        : null;
      // One Discord account must not merge two rows of the same source list.
      const ownerIsAnotherSourceRow = discordOwner && sourceNicks.has(discordOwner.nick);
      const alreadyImported = byDiscordParticipation && byDiscordParticipation.updatedAt >= previous.startedAt;
      const existing = byNick ?? (ownerIsAnotherSourceRow || alreadyImported ? null : discordOwner);
      const existingParticipation = existing
        ? (existing.id === discordOwner?.id
            ? byDiscordParticipation
            : await tx.playerTournamentParticipation.findUnique({
                where: { playerId_tournamentId: { playerId: existing.id, tournamentId: previous.tournamentId } },
              }))
        : null;
      const discordId = !discordOwner || discordOwner.id === existing?.id ? participant.discordId : undefined;
      const playedBefore = existingParticipation?.playedBefore ?? Boolean(existing);
      const isDisqualified = /disqualif/i.test(participant.tournamentStatus ?? "");
      const status = isDisqualified ? { isDisqualified: true, isActiveInDatabase: false } : {};
      const profile = {
        mmr: participant.mmr,
        mainRole: participant.mainRole,
        flexRole: participant.flexRole ?? null,
        stake: participant.bidSize,
        wallet: participant.wallet || undefined,
        telegramId: participant.telegramId || undefined,
        discordId: discordId || undefined,
        steamAccountId: participant.steamAccountId || undefined,
        lastImportedTournamentName: previous.tournament.name,
        lastSyncedAt: new Date(),
        ...status,
      };
      const player = existing
        ? await tx.player.update({
            where: { id: existing.id },
            data: {
              ...profile,
              nick: participant.nick,
              hasPlayedBefore: playedBefore,
              ...(existingParticipation ? {} : { adminParticipationCount: { increment: 1 } }),
            },
          })
        : await tx.player.create({
            data: {
              ...profile,
              nick: participant.nick,
              mmr: participant.mmr!,
              mainRole: participant.mainRole!,
              stake: participant.bidSize ?? 0,
              adminParticipationCount: 1,
            },
          });
      const tournamentData = {
        playedBefore,
        tournamentStatus: participant.tournamentStatus ?? null,
        queuePosition: participant.queuePosition ?? null,
        qualifyRating: participant.qualifyRating ?? null,
        bidSize: participant.bidSize ?? null,
        balance: participant.balance ?? null,
      };
      await tx.playerTournamentParticipation.upsert({
        where: { playerId_tournamentId: { playerId: player.id, tournamentId: previous.tournamentId } },
        create: { ...tournamentData, playerId: player.id, tournamentId: previous.tournamentId },
        update: tournamentData,
      });
      if (existing) updated++;
      else created++;
    }

    const done = offset + participants.length === previous.total;
    const saved = await tx.adminTournamentSyncRun.update({
      where: { id: previous.id },
      data: {
        created: { increment: created },
        updated: { increment: updated },
        ...(done ? { status: "Completed", finishedAt: new Date(), errorLog: null } : {}),
      },
    });
    if (done) {
      await tx.adminTournament.update({
        where: { id: previous.tournamentId },
        data: { participantCount: saved.total, lastSyncedAt: new Date() },
      });
    }
    return importProgress(saved);
  }, { timeout: 30_000 });
}

export interface TeamImportResult {
  created: number;
  updated: number;
  failed: number;
  total: number;
  errors: string[];
}

type TeamImportContinuation = { syncRunId: string; offset: number };

interface TeamImportProgress extends TeamImportResult {
  syncRunId: string;
  processed: number;
  done: boolean;
}

interface TeamImportState {
  teams: { id: string; name: string; modelSlug?: string }[];
  participants: [string, string][];
  rosters: [string, string[]][];
}

const TEAM_IMPORT_RUNNING = "TeamImportRunning";
const TEAM_IMPORT_COMPLETED = "TeamImportCompleted";
const TEAM_IMPORT_BATCH = 2;

export async function importTournamentTeamBatch(
  externalTournamentId: string,
  continuation?: TeamImportContinuation,
): Promise<TeamImportProgress> {
  const signal = AbortSignal.timeout(100_000);
  const tournament = await prisma.adminTournament.findUnique({ where: { externalId: externalTournamentId } });
  if (!tournament) throw new Error("Сначала импортируйте участников турнира.");

  const progress = (run: { id: string; status: string; created: number; updated: number; failed: number; total: number }, processed: number): TeamImportProgress => ({
    syncRunId: run.id, processed, total: run.total, created: run.created, updated: run.updated, failed: run.failed,
    errors: [], done: run.status === TEAM_IMPORT_COMPLETED,
  });

  if (!continuation) {
    const startedSince = new Date(Date.now() - IMPORT_MAX_AGE_MS);
    const where = { tournamentId: tournament.id, status: TEAM_IMPORT_RUNNING, startedAt: { gt: startedSince } };
    const current = await prisma.adminTournamentSyncRun.findFirst({ where, orderBy: { startedAt: "desc" } });
    if (current?.errorLog) return progress(current, (JSON.parse(current.errorLog) as TeamImportState).rosters.length);

    await adminLogin(signal);
    const teams = await fetchTournamentTeams(externalTournamentId, signal);
    const participants = await fetchParticipantList(externalTournamentId, signal);
    if (!teams.length || teams.some(team => team.id.startsWith("__idx_")) ||
        new Set(teams.map(team => team.name)).size !== teams.length) {
      throw new Error("Не удалось подтвердить список команд в админке.");
    }
    if (participants.length < teams.length * 5) throw new Error("Список участников турнира неполный.");
    const state: TeamImportState = { teams, participants: participants.map(p => [p.uuid, p.nick]), rosters: [] };
    const run = await prisma.adminTournamentSyncRun.create({
      data: { tournamentId: tournament.id, status: TEAM_IMPORT_RUNNING, total: teams.length, errorLog: JSON.stringify(state) },
    });
    return progress(run, 0);
  }

  const run = await prisma.adminTournamentSyncRun.findFirst({
    where: { id: continuation.syncRunId, tournamentId: tournament.id },
  });
  if (!run || ![TEAM_IMPORT_RUNNING, TEAM_IMPORT_COMPLETED].includes(run.status)) {
    throw new Error("Запуск импорта команд недоступен. Начните импорт снова.");
  }
  if (run.status === TEAM_IMPORT_COMPLETED) return progress(run, run.total);
  if (!run.errorLog || Date.now() - run.startedAt.getTime() >= IMPORT_MAX_AGE_MS) {
    throw new Error("Запуск импорта команд устарел. Начните импорт снова.");
  }
  const state = JSON.parse(run.errorLog) as TeamImportState;
  const offset = state.rosters.length;
  if (continuation.offset < offset) return progress(run, offset);
  if (continuation.offset !== offset) throw new Error("Неверная позиция импорта команд.");

  await adminLogin(signal);
  const uuidToNick = new Map(state.participants);
  const nickSet = new Set(uuidToNick.values());
  const batch = await Promise.all(state.teams.slice(offset, offset + TEAM_IMPORT_BATCH).map(async (team) => {
    try {
      const nicks = await fetchTeamMemberNicks(team.id, uuidToNick, team.modelSlug, signal);
      if (nicks.length !== 5 || new Set(nicks).size !== 5 || nicks.some(nick => !nickSet.has(nick))) {
        throw new Error("Не удалось подтвердить все пять мест в составе.");
      }
      return [team.name, nicks] as [string, string[]];
    } catch (error) {
      throw new Error(`${team.name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }));
  state.rosters.push(...batch);
  const done = state.rosters.length === run.total;
  return prisma.$transaction(async (tx) => {
    // Claim this batch before publishing results. A delayed duplicate request cannot write twice.
    const claimed = await tx.adminTournamentSyncRun.updateMany({
      where: { id: run.id, status: TEAM_IMPORT_RUNNING, errorLog: run.errorLog },
      data: { errorLog: JSON.stringify(state) },
    });
    if (claimed.count === 0) {
      const latest = await tx.adminTournamentSyncRun.findUniqueOrThrow({ where: { id: run.id } });
      return progress(latest, latest.errorLog ? (JSON.parse(latest.errorLog) as TeamImportState).rosters.length : latest.total);
    }
    if (!done) return progress(run, state.rosters.length);

    const result = await saveTeamRosters(new Map(state.rosters), externalTournamentId, tx);
    if (result.failed > 0) throw new Error(result.errors.join("\n"));
    const saved = await tx.adminTournamentSyncRun.update({
      where: { id: run.id },
      data: {
        status: TEAM_IMPORT_COMPLETED, created: result.created, updated: result.updated,
        finishedAt: new Date(), errorLog: null,
      },
    });
    return progress(saved, saved.total);
  }, { timeout: 45_000 });
}

export async function importTournamentTeams(
  externalTournamentId: string,
  localTournamentId?: string
): Promise<TeamImportResult> {
  const signal = AbortSignal.timeout(220_000);
  await adminLogin(signal);

  const participants = await fetchParticipantList(externalTournamentId, signal);
  const teamMap = new Map<string, string[]>(); // teamName → [nick, ...]

  for (const p of participants) {
    if (!p.team || !p.nick) continue;
    if (!teamMap.has(p.team)) teamMap.set(p.team, []);
    teamMap.get(p.team)!.push(p.nick);
  }

  if (teamMap.size === 0) {
    const teamInfos = await fetchTournamentTeams(externalTournamentId);

    if (teamInfos.length === 0) {
      return {
        created: 0, updated: 0, failed: 0, total: 0,
        errors: ["Поле «команда» не найдено у участников, и ни один из разделов /admin/tournaments/team/, /admin/tournaments/tournamentteam/ и аналогов недоступен. Проверьте URL в Django-админке."],
      };
    }

    const uuidToNick = new Map(participants.map(({ uuid, nick }) => [uuid, nick]));
    const nickSet = new Set(uuidToNick.values());
    const batchSize = 2;

    for (let offset = 0; offset < teamInfos.length; offset += batchSize) {
      const batch = teamInfos.slice(offset, offset + batchSize);
      const members = await Promise.all(batch.map(info =>
        info.id.startsWith("__idx_")
          ? Promise.resolve([])
          : fetchTeamMemberNicks(info.id, uuidToNick, info.modelSlug, signal).catch((error: unknown) => {
              throw new Error(`${info.name}: ${error instanceof Error ? error.message : String(error)}`);
            })
      ));
      for (const [index, info] of batch.entries()) {
        teamMap.set(info.name, members[index].filter(nick => nickSet.has(nick)));
      }
    }
  }

  return saveTeamRosters(teamMap, externalTournamentId, prisma);
}

async function saveTeamRosters(
  teamMap: Map<string, string[]>,
  externalTournamentId: string,
  db: Prisma.TransactionClient,
): Promise<TeamImportResult> {
  let created = 0, updated = 0, failed = 0;
  const errors: string[] = [];

  // Resolve every roster before writing any team. A separate participant import
  // may still be running; never turn unresolved players into empty team slots.
  const resolvedRosters = new Map<string, string[]>();
  const assignedPlayers = new Set<string>();
  for (const [teamName, nicks] of teamMap) {
    if (nicks.length !== 5 || new Set(nicks).size !== 5) {
      throw new Error(`${teamName}: найдено ${nicks.length} игроков вместо 5. Составы сохранены без изменений`);
    }
    const players = await db.player.findMany({ where: { nick: { in: nicks } } });
    const playerMap = new Map(players.map(p => [p.nick, p.id]));
    const missing = nicks.filter(nick => !playerMap.has(nick));
    if (missing.length) {
      throw new Error(`${teamName}: участники ещё не импортированы: ${missing.join(", ")}. Дождитесь завершения импорта участников и повторите импорт команд`);
    }
    const ids = nicks.map(nick => playerMap.get(nick)!);
    if (ids.some(id => assignedPlayers.has(id))) {
      throw new Error(`${teamName}: игрок указан в нескольких командах. Составы сохранены без изменений`);
    }
    ids.forEach(id => assignedPlayers.add(id));
    resolvedRosters.set(teamName, ids);
  }

  for (const teamName of teamMap.keys()) {
    try {
      const ids = resolvedRosters.get(teamName)!;

      const playerData = {
        player1Id: ids[0],
        player2Id: ids[1],
        player3Id: ids[2],
        player4Id: ids[3],
        player5Id: ids[4],
      };

      const existing = await db.team.findFirst({ where: { name: teamName } });
      if (existing) {
        await db.team.update({ where: { id: existing.id }, data: playerData });
        updated++;
      } else {
        await db.team.create({ data: { name: teamName, ...playerData } });
        created++;
      }
    } catch (err: unknown) {
      failed++;
      errors.push(`${teamName}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (failed === 0) {
    await db.adminTournament.updateMany({
      where: { externalId: String(externalTournamentId) },
      data: { teamNamesJson: JSON.stringify([...teamMap.keys()]) },
    });
  }

  return { created, updated, failed, total: teamMap.size, errors };
}

export interface DisqualifiedSyncResult {
  found: number;
  marked: number;
  alreadyMarked: number;
  errors: string[];
}

/** Sync disqualified status from the external admin without doing a full import.
 *  Only reads participant list pages — fast (~5s for 100 participants). */
export async function syncDisqualifiedPlayers(
  externalTournamentId: string
): Promise<DisqualifiedSyncResult> {
  await adminLogin();

  const statuses = await fetchParticipantStatuses(externalTournamentId);
  const disqualified = statuses.filter((p) => /disqualif/i.test(p.tournamentStatus));

  let marked = 0;
  let alreadyMarked = 0;
  const errors: string[] = [];

  for (const p of disqualified) {
    try {
      const player = await prisma.player.findUnique({
        where: { nick: p.nick },
        select: { id: true, isDisqualified: true },
      });
      if (!player) {
        errors.push(`${p.nick}: игрок не найден в базе — сначала импортируйте участников`);
        continue;
      }
      if (player.isDisqualified) {
        alreadyMarked++;
        continue;
      }
      await prisma.player.update({
        where: { id: player.id },
        data: { isDisqualified: true, isActiveInDatabase: false },
      });
      marked++;
    } catch (err: unknown) {
      errors.push(`${p.nick}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return { found: disqualified.length, marked, alreadyMarked, errors };
}

export interface PoolSyncResult {
  added: number;
  updated: number;
  notFound: number;
  errors: string[];
}

export async function syncPoolFromAdminWaitingList(
  externalTournamentId: string,
  localTournamentId?: string
): Promise<PoolSyncResult> {
  await adminLogin();
  const waitingList = await fetchWaitingList(externalTournamentId);

  if (waitingList.length === 0) {
    throw new Error("Источник вернул пустой список ожидания; текущий пул оставлен без изменений");
  }

  const positionsByNick = new Map<string, number | null>();
  for (const item of waitingList) {
    if (item.nick && !positionsByNick.has(item.nick)) {
      positionsByNick.set(item.nick, item.queuePosition ?? null);
    }
  }

  return prisma.$transaction(async (tx) => {
    const tournament = await tx.adminTournament.findUnique({
      where: { externalId: externalTournamentId },
      select: { id: true },
    });
    const recentImport = tournament && await tx.adminTournamentSyncRun.findFirst({
      where: { tournamentId: tournament.id, status: { in: ["Running", "Completed", "Failed"] } },
      orderBy: { startedAt: "desc" },
      select: { status: true },
    });
    if (recentImport?.status === "Running") {
      throw new Error("Дождитесь завершения импорта участников перед обновлением очереди.");
    }
    const importedPlayers = await tx.player.findMany({
      where: { nick: { in: [...positionsByNick.keys()] } },
      select: { id: true, nick: true, mmr: true, mainRole: true, isDisqualified: true, isActiveInDatabase: true },
    });
    if (importedPlayers.length !== positionsByNick.size ||
        importedPlayers.some(player => player.mmr <= 0 || player.mainRole < 1 || player.mainRole > 5)) {
      throw new Error("Для части очереди нет данных участников. Завершите импорт перед обновлением очереди.");
    }
    const players = importedPlayers.filter(player => !player.isDisqualified && player.isActiveInDatabase);
    if (players.length === 0) {
      throw new Error("Игроки из списка ожидания не найдены в базе замен");
    }

    const entries = await tx.substitutionPoolEntry.findMany({
      where: { status: "Active" },
      orderBy: [{ joinTime: "asc" }, { id: "asc" }],
    });
    const entriesByPlayer = new Map(
      uniquePoolPlayers(orderPoolEntries(entries)).map((entry) => [entry.playerId, entry])
    );

    let added = 0;
    let updated = 0;
    const retainedIds: string[] = [];
    for (const player of players) {
      const adminQueuePosition = positionsByNick.get(player.nick) ?? null;
      const existing = entriesByPlayer.get(player.id);
      if (existing) {
        retainedIds.push(existing.id);
        if (
          existing.adminQueuePosition !== adminQueuePosition ||
          existing.source !== "admin_queue" ||
          existing.joinTime.getTime() !== existing.createdAt.getTime()
        ) {
          await tx.substitutionPoolEntry.update({
            where: { id: existing.id },
            // An explicit sync makes the admin queue authoritative again.
            // A subsequent local return clears this priority until the next sync.
            data: { adminQueuePosition, source: "admin_queue", joinTime: existing.createdAt },
          });
          updated++;
        }
      } else {
        const now = new Date();
        const created = await tx.substitutionPoolEntry.create({
          data: { playerId: player.id, source: "admin_queue", adminQueuePosition, status: "Active", joinTime: now, createdAt: now },
        });
        retainedIds.push(created.id);
        added++;
      }
    }

    await tx.substitutionPoolEntry.updateMany({
      where: { status: "Active", id: { notIn: retainedIds } },
      data: { status: "Inactive" },
    });

    return { added, updated, notFound: 0, errors: [] };
  }, { timeout: 30_000 });
}

export interface ScheduleImportResult {
  imported: number;
  skipped: number;
  errors: string[];
}

const MATCH_MS = 1.5 * 60 * 60 * 1000;

export async function importTournamentSchedule(
  externalTournamentId: string,
  clearExisting = false
): Promise<ScheduleImportResult> {
  await adminLogin();

  const matches = await fetchTournamentScheduleData(externalTournamentId);
  if (matches.length === 0) {
    return {
      imported: 0,
      skipped: 0,
      errors: ["Расписание не найдено в admin. Проверьте URL /admin/tournaments/match/ или /admin/tournaments/game/"],
    };
  }

  // Sync completed matches from admin: mark/create them locally before any deleteMany
  const completedInAdmin = matches.filter(m => {
    const s = (m.adminStatus ?? "").toLowerCase();
    return s && s !== "pending" && s !== "scheduled" && s !== "запланирован";
  });
  console.log(
    "[schedule-import] non-pending in admin:", completedInAdmin.length,
    "statuses:", [...new Set(completedInAdmin.map(m => m.adminStatus))]
  );
  for (const m of completedInAdmin) {
    if (!m.homeTeam || !m.awayTeam) continue;
    const existing = await prisma.tournamentMatch.findFirst({
      where: { homeTeam: m.homeTeam, awayTeam: m.awayTeam },
    });
    if (existing) {
      if (!["Completed", "TechLoss", "Postponed"].includes(existing.status)) {
        await prisma.tournamentMatch.update({
          where: { id: existing.id },
          data: { status: "Completed", updatedAt: new Date() },
        });
      }
    } else if (m.scheduledAt) {
      await prisma.tournamentMatch.create({
        data: {
          round: m.round || 1,
          slot: 999,
          homeTeam: m.homeTeam,
          awayTeam: m.awayTeam,
          scheduledAt: m.scheduledAt,
          endsAt: m.endsAt ?? new Date(m.scheduledAt.getTime() + MATCH_MS),
          status: "Completed",
        },
      });
    }
  }

  if (clearExisting) {
    // Only delete non-completed matches when clearing
    await prisma.tournamentMatch.deleteMany({ where: { status: { not: "Completed" } } });
  }

  // Only import matches with "Pending" status from admin (skip completed/other)
  const pendingMatches = matches.filter(m => {
    const s = (m.adminStatus ?? "").toLowerCase();
    return !s || s === "pending" || s === "scheduled" || s === "запланирован";
  });

  let imported = 0;
  let skipped = 0;
  const errors: string[] = [];

  for (let i = 0; i < pendingMatches.length; i++) {
    const m = pendingMatches[i];
    if (!m.homeTeam || !m.awayTeam) {
      skipped++;
      continue;
    }

    const scheduledAt = m.scheduledAt;
    if (!scheduledAt) {
      errors.push(`Матч ${m.homeTeam} vs ${m.awayTeam}: не удалось распарсить время начала`);
      skipped++;
      continue;
    }

    const endsAt = m.endsAt ?? new Date(scheduledAt.getTime() + MATCH_MS);

    // Skip if this exact match already exists in DB (avoid duplicates on re-import)
    const existing = await prisma.tournamentMatch.findFirst({
      where: { homeTeam: m.homeTeam, awayTeam: m.awayTeam, scheduledAt },
    });
    if (existing) {
      skipped++;
      continue;
    }

    // Also skip if already completed in our DB
    const completedVersion = await prisma.tournamentMatch.findFirst({
      where: { homeTeam: m.homeTeam, awayTeam: m.awayTeam, status: "Completed" },
    });
    if (completedVersion) {
      skipped++;
      continue;
    }

    try {
      await prisma.tournamentMatch.create({
        data: {
          round: m.round || 1,
          slot: i,
          homeTeam: m.homeTeam,
          awayTeam: m.awayTeam,
          scheduledAt,
          endsAt,
        },
      });
      imported++;
    } catch (err: unknown) {
      errors.push(`${m.homeTeam} vs ${m.awayTeam}: ${err instanceof Error ? err.message : String(err)}`);
      skipped++;
    }
  }

  await recalculateMatchStats().catch(() => {});

  return { imported, skipped, errors };
}
