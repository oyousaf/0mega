import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { dataPath } from "@/lib/dataDir";

/**
 * Daily bars for strategy research, cached under data/research/.
 * US equities: Alpaca consolidated (SIP) history, split- and
 * dividend-adjusted, which the free plan allows for anything older than
 * 15 minutes. Crypto: Binance spot daily klines (UTC days).
 */

export type DailyBar = { date: string; open: number; high: number; low: number; close: number };

async function fetchJson<T>(url: string, headers: Record<string, string> = {}, attempt = 0): Promise<T> {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(30_000) });
  if (res.status === 429 && attempt < 5) {
    await new Promise((r) => setTimeout(r, 2_000 * (attempt + 1)));
    return fetchJson(url, headers, attempt + 1);
  }
  if (!res.ok) throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 160)}`);
  return (await res.json()) as T;
}

async function alpacaDaily(symbols: string[], from: string, to: string) {
  const key = process.env.ALPACA_DATA_KEY ?? process.env.ALPACA_PAPER_API_KEY;
  const secret = process.env.ALPACA_DATA_SECRET ?? process.env.ALPACA_PAPER_SECRET_KEY;
  if (!key || !secret) throw new Error("Alpaca data keys missing (ALPACA_DATA_* or ALPACA_PAPER_*)");
  const headers = { "APCA-API-KEY-ID": key.trim(), "APCA-API-SECRET-KEY": secret.trim() };

  const out = new Map<string, DailyBar[]>(symbols.map((s) => [s, []]));
  let pageToken: string | null = null;
  do {
    const params = new URLSearchParams({
      symbols: symbols.join(","),
      timeframe: "1Day",
      start: `${from}T00:00:00Z`,
      end: `${to}T00:00:00Z`,
      limit: "10000",
      feed: "sip",
      adjustment: "all",
      sort: "asc",
    });
    if (pageToken) params.set("page_token", pageToken);
    const data = await fetchJson<{
      bars?: Record<string, { t: string; o: number; h: number; l: number; c: number }[]>;
      next_page_token?: string | null;
    }>(`https://data.alpaca.markets/v2/stocks/bars?${params}`, headers);
    for (const [symbol, bars] of Object.entries(data.bars ?? {})) {
      // Alpaca stamps daily bars at New York midnight; the date is what counts.
      const list = out.get(symbol);
      for (const b of bars) {
        list?.push({ date: new Date(Date.parse(b.t) + 12 * 3_600_000).toISOString().slice(0, 10), open: b.o, high: b.h, low: b.l, close: b.c });
      }
    }
    pageToken = data.next_page_token ?? null;
  } while (pageToken);
  return out;
}

async function binanceDaily(symbol: string, from: string, to: string) {
  const bars: DailyBar[] = [];
  let cursor = Date.parse(`${from}T00:00:00Z`);
  const end = Date.parse(`${to}T00:00:00Z`);
  while (cursor < end) {
    const rows = await fetchJson<unknown[][]>(
      `https://api.binance.com/api/v3/klines?symbol=${symbol}USDT&interval=1d&startTime=${cursor}&endTime=${end - 1}&limit=1000`,
    );
    if (!rows.length) break;
    for (const k of rows) {
      bars.push({
        date: new Date(Number(k[0])).toISOString().slice(0, 10),
        open: Number(k[1]),
        high: Number(k[2]),
        low: Number(k[3]),
        close: Number(k[4]),
      });
    }
    cursor = Number(rows[rows.length - 1][0]) + 86_400_000;
  }
  return bars;
}

const file = (symbol: string, from: string, to: string) => dataPath("research", `${symbol}-1d-${from}-${to}.json`);

async function save(path: string, bars: DailyBar[]) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(bars));
}

export async function loadDaily(
  equities: string[],
  crypto: string[],
  from: string,
  to: string,
): Promise<Map<string, DailyBar[]>> {
  const result = new Map<string, DailyBar[]>();
  const missing: string[] = [];

  for (const s of equities) {
    if (existsSync(file(s, from, to))) result.set(s, JSON.parse(await readFile(file(s, from, to), "utf8")));
    else missing.push(s);
  }
  if (missing.length) {
    process.stdout.write(`  fetching ${missing.length} equities (daily) from Alpaca…\n`);
    const fetched = await alpacaDaily(missing, from, to);
    for (const s of missing) {
      const bars = fetched.get(s) ?? [];
      await save(file(s, from, to), bars);
      result.set(s, bars);
    }
  }

  for (const s of crypto) {
    if (existsSync(file(s, from, to))) {
      result.set(s, JSON.parse(await readFile(file(s, from, to), "utf8")));
      continue;
    }
    process.stdout.write(`  fetching ${s} (daily) from Binance…\n`);
    const bars = await binanceDaily(s, from, to);
    await save(file(s, from, to), bars);
    result.set(s, bars);
  }
  return result;
}
