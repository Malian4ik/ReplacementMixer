import { NextRequest, NextResponse } from "next/server";
import { getSessionFromCookies } from "@/lib/auth";
import { importTournamentTeamBatch } from "@/services/admin-tournament-import.service";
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
  const parsed = Schema.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) return NextResponse.json({ error: "Нужен корректный запрос импорта" }, { status: 400 });

  try {
    const result = await importTournamentTeamBatch(parsed.data.tournamentId, parsed.data.continuation);
    return NextResponse.json(result);
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "Ошибка импорта команд" }, { status: 500 });
  }
}
