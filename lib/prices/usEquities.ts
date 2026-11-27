import type { Candle } from "@/types/trade";
import { zonedParts } from "@/lib/market/sessions";

/**
 * US equity bars from Alpaca's free market-data API (IEX feed). One request
 * returns bars for every engine symbol, so the whole universe costs one
 * call per bar instead of one per symbol. Only regular-session bars
 * (09:30–16:00 New York) are kept: pre- and post-market IEX prints are thin.
 *
 * Market data only; Alpaca is not used for execution.
 */

type AlpacaBar = { t: string; o: number; h: number; l: number; c: number; v: number };
type AlpacaBarsResponse = {
  bars?: Record<string, AlpacaBar[]> | null;
  next_page_token?: string | null;
  message?: string;
};

const TIMEFRAMES: Record<string, { alpaca: string; ms: number }> = {
  "1m": { alpaca: "1Min", ms: 60_000 },
  "5m": { alpaca: "5Min", ms: 300_000 },
  "15m": { alpaca: "15Min", ms: 900_000 },
};

// Enough calendar days to hold 200+ regular-session 5m bars across a
// weekend plus a holiday or half-day.
const HISTORY_DAYS = 10;
const MAX_PAGES = 8;

type BatchCache = {
  symbols: Set<string>;
  bars: Map<string, Candle[]>;
  fetchedAt: number;
  inflight: Promise<void> | null;
};

declare global {
  var __OMEGA_US_BARS__: Map<string, BatchCache> | undefined;
}

function caches() {
  globalThis.__OMEGA_US_BARS__ ??= new Map();
  return globalThis.__OMEGA_US_BARS__;
}

function credentials() {
  const key = process.env.ALPACA_DATA_KEY ?? process.env.ALPACA_PAPER_API_KEY;
  const secret = process.env.ALPACA_DATA_SECRET ?? process.env.ALPACA_PAPER_SECRET_KEY;
  if (!key || !secret) throw new Error("ALPACA_DATA_KEY/SECRET (or ALPACA_PAPER_*) not set");
  return { key: key.trim(), secret: secret.trim() };
}

function regularSession(ms: number) {
  const p = zonedParts(ms, "America/New_York");
  const minutes = p.hour * 60 + p.minute;
  return p.weekday >= 1 && p.weekday <= 5 && minutes >= 570 && minutes < 960;
}

async function fetchBatch(cache: BatchCache, timeframe: string) {
  const tf = TIMEFRAMES[timeframe];
  const { key, secret } = credentials();
  const symbols = [...cache.symbols].sort();
  const completedBefore = Date.now() - 2_000;
  const out = new Map<string, Candle[]>(symbols.map((s) => [s, []]));

  let pageToken: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const params = new URLSearchParams({
      symbols: symbols.join(","),
      timeframe: tf.alpaca,
      start: new Date(Date.now() - HISTORY_DAYS * 86_400_000).toISOString(),
      limit: "10000",
      feed: "iex",
      adjustment: "split",
      sort: "asc",
    });
    if (pageToken) params.set("page_token", pageToken);

    const res = await fetch(`https://data.alpaca.markets/v2/stocks/bars?${params}`, {
      signal: AbortSignal.timeout(15_000),
      headers: { "APCA-API-KEY-ID": key, "APCA-API-SECRET-KEY": secret, Accept: "application/json" },
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`Alpaca bars HTTP ${res.status} ${text.slice(0, 120)}`);
    }
    const data = (await res.json()) as AlpacaBarsResponse;

    for (const [symbol, bars] of Object.entries(data.bars ?? {})) {
      const list = out.get(symbol);
      if (!list) continue;
      for (const b of bars) {
        const timestamp = Date.parse(b.t);
        if (
          Number.isFinite(timestamp) &&
          timestamp + tf.ms <= completedBefore &&
          regularSession(timestamp) &&
          [b.o, b.h, b.l, b.c].every(Number.isFinite) &&
          b.h >= b.l
        ) {
          list.push({ timestamp, open: b.o, high: b.h, low: b.l, close: b.c, volume: b.v ?? 0 });
        }
      }
    }

    pageToken = data.next_page_token ?? null;
    if (!pageToken) break;
  }

  for (const list of out.values()) list.sort((a, b) => a.timestamp - b.timestamp);
  cache.bars = out;
  cache.fetchedAt = Date.now();
}

export function getUsEquityProvider(symbol: string, timeframe: string) {
  const tf = TIMEFRAMES[timeframe];
  if (!tf) throw new Error(`[US_EQUITY_PROVIDER] unsupported timeframe ${timeframe}`);

  const store = caches();
  let cache = store.get(timeframe);
  if (!cache) {
    cache = { symbols: new Set(), bars: new Map(), fetchedAt: 0, inflight: null };
    store.set(timeframe, cache);
  }
  cache.symbols.add(symbol);
  const batch = cache;

  return {
    async fetchCandles(): Promise<Candle[]> {
      const now = Date.now();
      const cached = batch.bars.get(symbol) ?? [];
      const newest = cached[cached.length - 1]?.timestamp ?? 0;
      const expectedLatest = Math.floor((now - 2_000) / tf.ms) * tf.ms - tf.ms;
      const sameMinute = Math.floor(batch.fetchedAt / 60_000) === Math.floor(now / 60_000);

      // Reuse the batch when it already holds the latest completed bar, or
      // when it was fetched this minute and the bar isn't out yet (or the
      // market is closed and it never will be).
      const fresh =
        batch.bars.has(symbol) &&
        (newest >= expectedLatest || (sameMinute && !regularSession(expectedLatest)));
      // ...and never refetch more than once every 5 s (late-bar retries).
      if (fresh || (batch.inflight === null && now - batch.fetchedAt < 5_000)) {
        return cached;
      }

      batch.inflight ??= fetchBatch(batch, timeframe)
        .catch((err: unknown) => {
          console.warn("[US_EQUITY_PROVIDER_FETCH_ERROR]", {
            message: err instanceof Error ? err.message : String(err),
          });
          batch.fetchedAt = Date.now();
        })
        .finally(() => {
          batch.inflight = null;
        });
      await batch.inflight;

      return batch.bars.get(symbol) ?? cached;
    },
  };
}
