import { dataPath, readJsonFile, writeJsonFile } from "@/lib/dataDir";
import type { WhitelistEntry } from "@/lib/compliance/halaalWhitelist";

/**
 * EODHD daily bars for London and European listings.
 *
 * Free tier: 20 API calls a day and one year of history. Every request is
 * one call, so this module
 *   - keeps each ticker's history on disk (data/eodhd/<ticker>.json) and
 *     only asks for the days it is missing,
 *   - counts calls per UTC day on disk and refuses to exceed the budget
 *     (EODHD_DAILY_CALLS, default 20),
 *   - never fetches from a dashboard request: pages read the cache only.
 */

export type EodBar = { date: string; open: number; high: number; low: number; close: number };

const EXCHANGE_CODE: Record<string, string> = {
  XLON: "LSE",
  XAMS: "AS",
  XETR: "XETRA",
  XPAR: "PA",
  XSWX: "SW",
  XCSE: "CO",
};

export function eodhdTicker(entry: Pick<WhitelistEntry, "symbol" | "exchange">) {
  const code = EXCHANGE_CODE[entry.exchange.mic];
  return code ? `${entry.symbol}.${code}` : null;
}

export function eodhdConfigured() {
  return Boolean(process.env.EODHD_API_KEY?.trim());
}

const dailyBudget = () => {
  const n = Number(process.env.EODHD_DAILY_CALLS);
  return Number.isFinite(n) && n > 0 ? n : 20;
};

type Usage = { day: string; calls: number };
const usageFile = () => dataPath("eodhd", "usage.json");
const historyFile = (ticker: string) => dataPath("eodhd", `${ticker}.json`);

async function usage(): Promise<Usage> {
  const today = new Date().toISOString().slice(0, 10);
  const u = await readJsonFile<Usage>(usageFile());
  return u && u.day === today ? u : { day: today, calls: 0 };
}

export async function eodhdUsage() {
  const u = await usage();
  return { ...u, budget: dailyBudget(), remaining: Math.max(0, dailyBudget() - u.calls) };
}

export async function cachedHistory(ticker: string): Promise<EodBar[]> {
  return (await readJsonFile<EodBar[]>(historyFile(ticker))) ?? [];
}

/**
 * Bring one ticker's history up to date. Costs one call if anything is
 * missing; returns the (possibly unchanged) cached history and whether a
 * call was spent.
 */
export async function refreshHistory(ticker: string, needThrough: string) {
  const cached = await cachedHistory(ticker);
  const last = cached[cached.length - 1]?.date;
  if (last && last >= needThrough) return { bars: cached, called: false, error: null as string | null };

  const key = process.env.EODHD_API_KEY?.trim();
  if (!key) return { bars: cached, called: false, error: "EODHD_API_KEY not set" };

  const u = await usage();
  if (u.calls >= dailyBudget()) return { bars: cached, called: false, error: "EODHD daily call budget used" };

  // Ask only for missing days; a year back on first load (free-tier limit).
  const from = last
    ? new Date(Date.parse(`${last}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10)
    : new Date(Date.now() - 366 * 86_400_000).toISOString().slice(0, 10);

  u.calls++;
  await writeJsonFile(usageFile(), u); // count before the request, so a crash can't overspend

  try {
    const res = await fetch(
      `https://eodhd.com/api/eod/${encodeURIComponent(ticker)}?api_token=${encodeURIComponent(key)}&fmt=json&period=d&from=${from}`,
      { signal: AbortSignal.timeout(20_000) },
    );
    if (!res.ok) {
      return { bars: cached, called: true, error: `EODHD ${ticker} HTTP ${res.status} ${(await res.text()).slice(0, 100)}` };
    }
    const rows = (await res.json()) as { date: string; open: number; high: number; low: number; close: number }[];
    const merged = new Map(cached.map((b) => [b.date, b]));
    for (const r of Array.isArray(rows) ? rows : []) {
      if ([r.open, r.high, r.low, r.close].every((x) => Number.isFinite(Number(x))) && Number(r.close) > 0) {
        merged.set(r.date, { date: r.date, open: Number(r.open), high: Number(r.high), low: Number(r.low), close: Number(r.close) });
      }
    }
    const bars = [...merged.values()].sort((a, b) => a.date.localeCompare(b.date));
    await writeJsonFile(historyFile(ticker), bars);
    return { bars, called: true, error: null };
  } catch (err) {
    return { bars: cached, called: true, error: `EODHD ${ticker} ${err instanceof Error ? err.message : String(err)}` };
  }
}
