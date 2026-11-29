import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Candle } from "@/types/trade";
import type { SymbolConfig } from "@/lib/trading/config/symbolConfig";
import { zonedParts } from "@/lib/market/sessions";
import { dataPath } from "@/lib/dataDir";

/**
 * Historical bars for backtests, cached under data/backtest/ so repeat runs
 * don't hit the APIs. Same sources as the live engine: Alpaca IEX for US
 * equities (regular session only) and Binance spot klines for crypto.
 */

const INTERVAL_MS: Record<string, number> = { "1m": 60_000, "5m": 300_000, "15m": 900_000 };
const ALPACA_TF: Record<string, string> = { "1m": "1Min", "5m": "5Min", "15m": "15Min" };

function regularSession(ms: number) {
  const p = zonedParts(ms, "America/New_York");
  const minutes = p.hour * 60 + p.minute;
  return p.weekday >= 1 && p.weekday <= 5 && minutes >= 570 && minutes < 960;
}

async function fetchJson<T>(url: string, headers: Record<string, string> = {}, attempt = 0): Promise<T> {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(30_000) });
  if (res.status === 429 && attempt < 5) {
    await new Promise((r) => setTimeout(r, 2_000 * (attempt + 1)));
    return fetchJson(url, headers, attempt + 1);
  }
  if (!res.ok) throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 160)}`);
  return (await res.json()) as T;
}

async function alpacaBars(symbols: string[], timeframe: string, from: number, to: number) {
  const key = process.env.ALPACA_DATA_KEY ?? process.env.ALPACA_PAPER_API_KEY;
  const secret = process.env.ALPACA_DATA_SECRET ?? process.env.ALPACA_PAPER_SECRET_KEY;
  if (!key || !secret) throw new Error("Alpaca data keys missing (ALPACA_DATA_* or ALPACA_PAPER_*)");
  const headers = { "APCA-API-KEY-ID": key.trim(), "APCA-API-SECRET-KEY": secret.trim() };

  const out = new Map<string, Candle[]>(symbols.map((s) => [s, []]));
  let pageToken: string | null = null;
  let pages = 0;
  do {
    const params = new URLSearchParams({
      symbols: symbols.join(","),
      timeframe: ALPACA_TF[timeframe],
      start: new Date(from).toISOString(),
      end: new Date(to).toISOString(),
      limit: "10000",
      feed: "iex",
      adjustment: "split",
      sort: "asc",
    });
    if (pageToken) params.set("page_token", pageToken);
    const data = await fetchJson<{
      bars?: Record<string, { t: string; o: number; h: number; l: number; c: number; v: number }[]>;
      next_page_token?: string | null;
    }>(`https://data.alpaca.markets/v2/stocks/bars?${params}`, headers);

    for (const [symbol, bars] of Object.entries(data.bars ?? {})) {
      const list = out.get(symbol);
      if (!list) continue;
      for (const b of bars) {
        const timestamp = Date.parse(b.t);
        if (regularSession(timestamp) && b.h >= b.l) {
          list.push({ timestamp, open: b.o, high: b.h, low: b.l, close: b.c, volume: b.v ?? 0 });
        }
      }
    }
    pageToken = data.next_page_token ?? null;
    pages++;
    if (pages % 10 === 0) process.stdout.write(`  alpaca: ${pages} pages\n`);
  } while (pageToken);

  return out;
}

async function binanceBars(symbol: string, timeframe: string, from: number, to: number) {
  const pair = `${symbol}USDT`;
  const step = INTERVAL_MS[timeframe];
  const bars: Candle[] = [];
  let cursor = from;
  while (cursor < to) {
    const rows = await fetchJson<unknown[][]>(
      `https://api.binance.com/api/v3/klines?symbol=${pair}&interval=${timeframe}&startTime=${cursor}&endTime=${to}&limit=1000`,
    );
    if (!rows.length) break;
    for (const k of rows) {
      bars.push({
        timestamp: Number(k[0]),
        open: Number(k[1]),
        high: Number(k[2]),
        low: Number(k[3]),
        close: Number(k[4]),
        volume: Number(k[5]),
      });
    }
    cursor = Number(rows[rows.length - 1][0]) + step;
  }
  return bars.filter((b) => b.timestamp + step <= to);
}

function cacheFile(symbol: string, timeframe: string, from: number, to: number) {
  const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  return dataPath("backtest", `${symbol}-${timeframe}-${day(from)}-${day(to)}.json`);
}

/** Bars per symbol for [from, to), from cache where possible */
export async function loadBars(configs: SymbolConfig[], from: number, to: number) {
  const result = new Map<string, Candle[]>();
  const missingEquities: SymbolConfig[] = [];

  for (const config of configs) {
    const file = cacheFile(config.symbol, config.timeframe, from, to);
    if (existsSync(file)) {
      result.set(config.symbol, JSON.parse(await readFile(file, "utf8")) as Candle[]);
    } else if (config.market === "equity") {
      missingEquities.push(config);
    } else {
      process.stdout.write(`  fetching ${config.symbol} from Binance…\n`);
      const bars = await binanceBars(config.symbol, config.timeframe, from, to);
      await save(file, bars);
      result.set(config.symbol, bars);
    }
  }

  // One batched Alpaca request per timeframe for every uncached equity.
  const byTf = new Map<string, SymbolConfig[]>();
  for (const c of missingEquities) byTf.set(c.timeframe, [...(byTf.get(c.timeframe) ?? []), c]);
  for (const [tf, list] of byTf) {
    process.stdout.write(`  fetching ${list.length} equities from Alpaca…\n`);
    const fetched = await alpacaBars(list.map((c) => c.symbol), tf, from, to);
    for (const c of list) {
      const bars = fetched.get(c.symbol) ?? [];
      await save(cacheFile(c.symbol, tf, from, to), bars);
      result.set(c.symbol, bars);
    }
  }

  return result;
}

async function save(file: string, bars: Candle[]) {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(bars));
}
