import { NextResponse } from "next/server";
import { fetchActiveGame } from "@/services/active-match.service";

export const preferredRegion = "fra1";

/** GET /api/schedule/matches/active
 *  Returns the currently active tournament match with team rosters.
 *  Result is cached for a few seconds inside the service.
 *  Returns null (200) when no active match is found.
 */
export async function GET() {
  try {
    const game = await fetchActiveGame();
    return NextResponse.json(game ?? null, {
      headers: { "Cache-Control": "no-store, max-age=0" },
    });
  } catch (err) {
    console.error("[GET /api/schedule/matches/active]", err);
    return NextResponse.json(
      { error: "Не удалось обновить активный матч. Повторите попытку." },
      { status: 503, headers: { "Cache-Control": "no-store, max-age=0" } }
    );
  }
}
