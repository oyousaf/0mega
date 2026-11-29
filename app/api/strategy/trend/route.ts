import { NextResponse } from "next/server";
import { pool } from "@/lib/db";
import {
  TREND_STRATEGY,
  computeTrendState,
  lastRuns,
  trendSchedulerStatus,
  trendUniverse,
} from "@/lib/strategies/trend200";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const [state, runs, held] = await Promise.all([
      computeTrendState(),
      lastRuns(5),
      pool.query<{ symbol: string; qty: string; entry_price: string; opened_at: Date }>(
        `SELECT symbol, qty, entry_price, opened_at FROM paper_trades
          WHERE strategy = $1 AND is_closed = false`,
        [TREND_STRATEGY],
      ),
    ]);
    const positions = new Map(held.rows.map((r) => [r.symbol, r]));

    return NextResponse.json({
      strategy: TREND_STRATEGY,
      asOf: state.asOf,
      universe: trendUniverse().length,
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
      scheduler: trendSchedulerStatus(),
      runs,
    });
  } catch (err) {
    console.error("[TREND_API_FAILED]", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Trend state unavailable" },
      { status: 503 },
    );
  }
}
