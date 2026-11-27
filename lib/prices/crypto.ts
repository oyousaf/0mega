import type { Candle } from "@/types/trade";

/**
 * Crypto candles from Binance's public spot klines (read-only market data).
 * This replaces a random-walk generator that produced synthetic prices.
 */

const INTERVALS = { "1m": "1m", "5m": "5m", "15m": "15m" } as const;

export function getCryptoProvider(symbol: string, timeframe: keyof typeof INTERVALS) {
  const intervalMs = Number.parseInt(timeframe, 10) * 60_000;

  return {
    async fetchCandles(): Promise<Candle[]> {
      const url =
        `https://api.binance.com/api/v3/klines?symbol=${symbol}` +
        `&interval=${INTERVALS[timeframe]}&limit=250`;

      const res = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(8_000) });
      if (!res.ok) throw new Error(`BINANCE_KLINES_HTTP_${res.status} ${symbol}`);

      const rows = (await res.json()) as unknown[][];
      const completedBefore = Date.now() - 1_000;

      return rows
        .map((k) => ({
          timestamp: Number(k[0]),
          open: Number(k[1]),
          high: Number(k[2]),
          low: Number(k[3]),
          close: Number(k[4]),
          volume: Number(k[5]),
        }))
        .filter(
          (c) =>
            Number.isFinite(c.timestamp) &&
            Number.isFinite(c.close) &&
            c.timestamp + intervalMs <= completedBefore,
        );
    },
  };
}
