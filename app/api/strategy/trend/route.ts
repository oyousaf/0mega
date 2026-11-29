import { NextResponse } from "next/server";
import { pool } from "@/lib/db";
import { LEGS, computeTrendState, lastRuns, legStatus } from "@/lib/strategies/trend200";
import { eodhdConfigured, eodhdUsage } from "@/lib/marketData/eodhd";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const legs = await Promise.all(
      LEGS.filter((l) => l.enabled()).map(async (leg) => {
        const [state, runs, held] = await Promise.all([
          computeTrendState(leg.id),
          lastRuns(leg.id, 5),
          pool.query<{ symbol: string; qty: string; entry_price: string; opened_at: Date }>(
            `SELECT symbol, qty, entry_price, opened_at FROM paper_trades
              WHERE strategy = $1 AND is_closed = false`,
            [leg.id],
          ),
        ]);
        const positions = new Map(held.rows.map((r) => [r.symbol, r]));
        return {
          ...legStatus(leg.id),
          asOf: state.asOf,
          missing: state.missing,
          rows: state.rows.map((r) => {
            const p = positions.get(r.symbol);
            return {
              ...r,
              held: Boolean(p),
              qty: p ? Number(p.qty) : null,
              entryPrice: p ? Number(p.entry_price) : null,
              openedAt: p?.opened_at ?? null,
            };
          }),
          runs,
        };
      }),
    );

    return NextResponse.json({
      legs,
      eodhd: eodhdConfigured() ? await eodhdUsage() : null,
    });
  } catch (err) {
    console.error("[TREND_API_FAILED]", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Trend state unavailable" },
      { status: 503 },
    );
  }
}
