import { NextResponse } from "next/server";
import { enabledWhitelist } from "@/lib/compliance/halaalWhitelist";
import { cachedHistory, warmHistory } from "@/lib/marketData/history";

export const dynamic = "force-dynamic";

/** Lookbacks in trading days: 1W, 2W, 1M, 3M, 6M */
const WINDOWS = [5, 10, 21, 63, 126] as const;

function momentum(closes: number[], n: number) {
  if (closes.length <= n) return null;
  const last = closes[closes.length - 1];
  const first = closes[closes.length - 1 - n];
  return ((last - first) / first) * 100;
}

function volatility(closes: number[], n: number) {
  if (closes.length <= n) return null;
  const slice = closes.slice(-(n + 1));
  const rets = slice.slice(1).map((c, i) => Math.log(c / slice[i]));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, r) => a + (r - mean) ** 2, 0) / Math.max(1, rets.length - 1);
  return Math.sqrt(variance) * Math.sqrt(252) * 100;
}

export async function GET() {
  const universe = enabledWhitelist();

  // Background: spend whatever analytics budget is free this minute.
  void warmHistory(universe);

  const series = await cachedHistory(universe.map((e) => e.symbol));
  const bySymbol = new Map(series.map((s) => [s.symbol, s]));

  const assets = universe
    .map((entry) => {
      const s = bySymbol.get(entry.symbol);
      const closes = s?.closes ?? [];
      if (closes.length <= WINDOWS[0]) return null;
      return {
        symbol: entry.symbol,
        region: entry.region,
        lastDate: s?.lastDate ?? null,
        cells: WINDOWS.map((w) => ({
          window: w,
          momentum: momentum(closes, w),
          volatility: volatility(closes, w),
        })),
      };
    })
    .filter((a): a is NonNullable<typeof a> => a !== null);

  return NextResponse.json({
    windows: WINDOWS,
    assets,
    coverage: {
      withData: assets.length,
      universe: universe.length,
      failed: series.filter((s) => s.error && s.closes.length === 0).map((s) => ({
        symbol: s.symbol,
        error: s.error,
      })),
    },
  });
}
