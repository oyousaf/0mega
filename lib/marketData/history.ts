import type { WhitelistEntry } from "@/lib/compliance/halaalWhitelist";
import { dataPath, readJsonFile, writeJsonFile } from "@/lib/dataDir";
import { tryAcquireTwelveData } from "./twelveData";

/**
 * Daily close history for analytics (never used for execution).
 * Twelve Data calls only spend the analytics share of the credit budget,
 * so the cache warms a few symbols per minute and the trading loop keeps
 * priority. Results persist to disk for 12 hours.
 */

const TTL_MS = 12 * 60 * 60_000;
const FAIL_TTL_MS = 6 * 60 * 60_000;
const OUTPUT_SIZE = 140;

export type DailySeries = {
  symbol: string;
  closes: number[];
  lastDate: string | null;
  source: string;
  fetchedAt: number;
  error?: string;
};

type CacheFile = Record<string, DailySeries>;

declare global {
  var __OMEGA_HISTORY__: CacheFile | undefined;
  var __OMEGA_HISTORY_LOADED__: boolean | undefined;
  var __OMEGA_HISTORY_WARMING__: boolean | undefined;
}

const cacheFile = () => dataPath("market", "daily-closes.json");

async function cache(): Promise<CacheFile> {
  if (!globalThis.__OMEGA_HISTORY_LOADED__) {
    globalThis.__OMEGA_HISTORY__ = (await readJsonFile<CacheFile>(cacheFile())) ?? {};
    globalThis.__OMEGA_HISTORY_LOADED__ = true;
  }
  globalThis.__OMEGA_HISTORY__ ??= {};
  return globalThis.__OMEGA_HISTORY__;
}

function fresh(s: DailySeries | undefined) {
  if (!s) return false;
  return Date.now() - s.fetchedAt < (s.error ? FAIL_TTL_MS : TTL_MS);
}

async function fetchTwelveData(entry: WhitelistEntry): Promise<DailySeries> {
  const key = process.env.TWELVE_DATA_API_KEY;
  if (!key) throw new Error("TWELVE_DATA_API_KEY missing");

  const params = new URLSearchParams({
    symbol: entry.symbol,
    interval: "1day",
    outputsize: String(OUTPUT_SIZE),
    timezone: "UTC",
    apikey: key,
  });
  if (entry.region !== "US") params.set("mic_code", entry.exchange.mic);

  const res = await fetch(`https://api.twelvedata.com/time_series?${params}`, {
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);

  const json = (await res.json()) as {
    code?: number;
    message?: string;
    values?: { datetime: string; close: string }[];
  };
  if (json.code || !Array.isArray(json.values)) {
    throw new Error(String(json.message ?? json.code ?? "no values").slice(0, 120));
  }

  const ordered = [...json.values].reverse();
  return {
    symbol: entry.symbol,
    closes: ordered.map((v) => Number(v.close)).filter((n) => Number.isFinite(n) && n > 0),
    lastDate: ordered[ordered.length - 1]?.datetime ?? null,
    source: "twelvedata",
    fetchedAt: Date.now(),
  };
}

/**
 * Fetch whatever the analytics budget allows right now, oldest first.
 * Returns immediately; callers read the cache.
 */
export async function warmHistory(entries: WhitelistEntry[]) {
  if (globalThis.__OMEGA_HISTORY_WARMING__) return;
  globalThis.__OMEGA_HISTORY_WARMING__ = true;

  try {
    const c = await cache();
    const stale = entries
      .filter((e) => !fresh(c[e.symbol]))
      .sort((a, b) => (c[a.symbol]?.fetchedAt ?? 0) - (c[b.symbol]?.fetchedAt ?? 0));

    let changed = false;

    for (const entry of stale) {
      if (!tryAcquireTwelveData("analytics")) break;
      try {
        c[entry.symbol] = await fetchTwelveData(entry);
      } catch (error) {
        c[entry.symbol] = {
          symbol: entry.symbol,
          closes: c[entry.symbol]?.closes ?? [],
          lastDate: c[entry.symbol]?.lastDate ?? null,
          source: "twelvedata",
          fetchedAt: Date.now(),
          error: error instanceof Error ? error.message : String(error),
        };
      }
      changed = true;
    }

    if (changed) await writeJsonFile(cacheFile(), c);
  } catch (error) {
    console.warn("[HISTORY_WARM_FAILED]", error);
  } finally {
    globalThis.__OMEGA_HISTORY_WARMING__ = false;
  }
}

export async function cachedHistory(symbols: string[]) {
  const c = await cache();
  return symbols.map((s) => c[s]).filter((s): s is DailySeries => Boolean(s));
}
