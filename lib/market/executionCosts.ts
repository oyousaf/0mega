import type { Candle } from "@/types/trade";
import type { SymbolConfig } from "@/lib/trading/config/symbolConfig";

export type SpreadEstimate = {
  /** Full bid/ask spread in basis points of the mid price */
  bps: number;
  source: "quote" | "model";
};

function clamp(value: number, min: number, max: number) {
  return Math.min(Math.max(value, min), max);
}

export function estimateSpread(
  candle: Candle,
  recentCandles: Candle[],
  config: SymbolConfig,
): SpreadEstimate {
  const mid = Number(candle.close);

  if (
    Number.isFinite(candle.bid) &&
    Number.isFinite(candle.ask) &&
    Number(candle.ask) > Number(candle.bid) &&
    mid > 0
  ) {
    return {
      bps: ((Number(candle.ask) - Number(candle.bid)) / mid) * 10_000,
      source: "quote",
    };
  }

  // No quote feed for bars: widen the base spread when the bar is unusually
  // wide relative to recent bars.
  const ranges = recentCandles
    .slice(-20)
    .map((item) => Number(item.high) - Number(item.low))
    .filter((value) => Number.isFinite(value) && value > 0);
  const typicalRange = ranges.length
    ? ranges.reduce((sum, value) => sum + value, 0) / ranges.length
    : 0;
  const currentRange = Math.max(Number(candle.high) - Number(candle.low), 0);
  const volatilityMultiplier = typicalRange > 0 ? clamp(currentRange / typicalRange, 1, 2.5) : 1;

  return {
    bps: config.baseSpreadBps * volatilityMultiplier,
    source: "model",
  };
}

export function executableEntryPrice(params: {
  midPrice: number;
  side: "BUY" | "SELL";
  spreadBps: number;
}) {
  const halfSpread = (params.midPrice * params.spreadBps) / 20_000;
  return params.side === "BUY"
    ? params.midPrice + halfSpread
    : params.midPrice - halfSpread;
}
