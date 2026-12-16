import { NextRequest, NextResponse } from "next/server";
import { importTournamentParticipants } from "@/services/admin-tournament-import.service";
import { getSessionFromCookies } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { z } from "zod";

export const maxDuration = 300;

const Schema = z.object({
  tournamentId: z.string().min(1),
  continuation: z.object({ syncRunId: z.string().min(1), offset: z.number().int().nonnegative() }).optional(),
});

export async function POST(req: NextRequest) {
  if ((await getSessionFromCookies())?.role !== "OWNER") {
    return NextResponse.json({ error: "Импорт доступен владельцу" }, { status: 403 });
  }
  const body = await req.json().catch(() => ({}));
  const parsed = Schema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Нужен tournamentId" }, { status: 400 });
  }
  try {
    const result = await importTournamentParticipants(parsed.data.tournamentId, parsed.data.continuation);
    return NextResponse.json(result);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "Ошибка импорта";
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}

/** Получить историю синхронизаций */
export async function GET() {
  const runs = await prisma.adminTournamentSyncRun.findMany({
    where: { status: { in: ["Running", "Completed", "Failed"] } },
    orderBy: { startedAt: "desc" },
    take: 20,
    include: { tournament: { select: { name: true } } },
  });
  return NextResponse.json(runs.map(run => ({ ...run, errorLog: run.status === "Running" ? null : run.errorLog })));
}
