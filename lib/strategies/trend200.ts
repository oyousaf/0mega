import { pool } from "@/lib/db";
import { HALAL_WHITELIST } from "@/lib/compliance/halalWhitelist";
import { zonedParts, zonedTimeToUtc, isSessionOpen } from "@/lib/market/sessions";
import { primaryAdapter, getExecutionAdapter } from "@/lib/execution/router";
import { convert } from "@/lib/marketData/fx";
import { getQuote } from "@/lib/marketData/quotes";
import { closeTrade, executeTradeIntent } from "@/lib/trading/automation/executionHelpers";

/**
 * Trend 200 (daily, long-only, US whitelist)
 * -------------------------------------------------
 * Hold each enabled US whitelist stock while its last close is above its
 * 200-day average; sell when it closes below. Decided on the previous
 * session's close, traded once a day shortly after the New York open
 * (09:40), so orders meet a live market. Each position is sized at
 * account value / universe size; no stops, no leverage.
 *
 * Tested in scripts/research.ts (trend 200): similar risk-adjusted return
 * to holding, with a shallower worst fall.
 */

export const TREND_STRATEGY = "TREND_200";
const SMA_DAYS = 200;
const RUN_AT = { hour: 9, minute: 40 }; // New York
const LAST_ENTRY = { hour: 15, minute: 30 };
const NY = "America/New_York";

export type TrendRow = {
  symbol: string;
  close: number;
  sma200: number;
  distancePct: number;
  above: boolean;
};

export type TrendState = { asOf: string; rows: TrendRow[]; computedAt: number };

declare global {
  var __OMEGA_TREND__:
    | { state: TrendState | null; timer: NodeJS.Timeout | null; running: boolean; lastError: string | null }
    | undefined;
}

function g() {
  globalThis.__OMEGA_TREND__ ??= { state: null, timer: null, running: false, lastError: null };
  return globalThis.__OMEGA_TREND__;
}

export function trendUniverse() {
  return HALAL_WHITELIST.filter((e) => e.region === "US" && e.enabled && e.assetClass === "equity").map(
    (e) => e.symbol,
  );
}

function nyDate(ms = Date.now()) {
  const p = zonedParts(ms, NY);
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

/** Completed daily closes (sessions before today in New York) */
async function fetchDailyCloses(symbols: string[]) {
  const key = process.env.ALPACA_DATA_KEY ?? process.env.ALPACA_PAPER_API_KEY;
  const secret = process.env.ALPACA_DATA_SECRET ?? process.env.ALPACA_PAPER_SECRET_KEY;
  if (!key || !secret) throw new Error("Alpaca data keys missing");
  const headers = { "APCA-API-KEY-ID": key.trim(), "APCA-API-SECRET-KEY": secret.trim() };

  const today = nyDate();
  const out = new Map<string, { date: string; close: number }[]>(symbols.map((s) => [s, []]));
  let pageToken: string | null = null;
  do {
    const params = new URLSearchParams({
      symbols: symbols.join(","),
      timeframe: "1Day",
      start: new Date(Date.now() - 420 * 86_400_000).toISOString(),
      // Free plan: consolidated (SIP) data is available up to 15 minutes ago.
      end: new Date(Date.now() - 16 * 60_000).toISOString(),
      limit: "10000",
      feed: "sip",
      adjustment: "split",
      sort: "asc",
    });
    if (pageToken) params.set("page_token", pageToken);
    const res = await fetch(`https://data.alpaca.markets/v2/stocks/bars?${params}`, {
      headers,
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new Error(`Alpaca daily bars HTTP ${res.status} ${(await res.text()).slice(0, 120)}`);
    const data = (await res.json()) as {
      bars?: Record<string, { t: string; c: number }[]>;
      next_page_token?: string | null;
    };
    for (const [symbol, bars] of Object.entries(data.bars ?? {})) {
      const list = out.get(symbol);
      for (const b of bars) {
        const date = nyDate(Date.parse(b.t) + 12 * 3_600_000);
        if (date < today && Number.isFinite(b.c)) list?.push({ date, close: b.c });
      }
    }
    pageToken = data.next_page_token ?? null;
  } while (pageToken);
  return out;
}

/** Above/below the 200-day average for each stock, cached for an hour */
export async function computeTrendState(force = false): Promise<TrendState> {
  const cached = g().state;
  if (!force && cached && Date.now() - cached.computedAt < 3_600_000 && cached.asOf) return cached;

  const closes = await fetchDailyCloses(trendUniverse());
  const rows: TrendRow[] = [];
  let asOf = "";
  for (const [symbol, list] of closes) {
    if (list.length < SMA_DAYS) continue;
    const window = list.slice(-SMA_DAYS);
    const sma200 = window.reduce((a, b) => a + b.close, 0) / SMA_DAYS;
    const last = list[list.length - 1];
    asOf = last.date > asOf ? last.date : asOf;
    rows.push({
      symbol,
      close: last.close,
      sma200,
      distancePct: (last.close / sma200 - 1) * 100,
      above: last.close > sma200,
    });
  }
  rows.sort((a, b) => b.distancePct - a.distancePct);
  const state = { asOf, rows, computedAt: Date.now() };
  g().state = state;
  return state;
}

async function automationEnabled() {
  const { rows } = await pool.query(`SELECT enabled FROM automation_state LIMIT 1`);
  return Boolean(rows[0]?.enabled);
}

async function heldPositions() {
  const { rows } = await pool.query<{ id: string; symbol: string; qty: string; entry_price: string }>(
    `SELECT id, symbol, qty, entry_price FROM paper_trades
      WHERE strategy = $1 AND is_closed = false`,
    [TREND_STRATEGY],
  );
  return rows;
}

async function referencePrice(symbol: string, fallback: number) {
  try {
    return (await getQuote(symbol, "stock")).price;
  } catch {
    return fallback;
  }
}

/** Is today a trading day with the US market open? (broker schedule first) */
function marketOpenNow() {
  const status = primaryAdapter().instrumentStatus("AAPL");
  return status.sessionOpen ?? isSessionOpen("US");
}

export function nextRunAt(now = Date.now()) {
  for (let d = 0; d < 8; d++) {
    const p = zonedParts(now + d * 86_400_000, NY);
    if (p.weekday < 1 || p.weekday > 5) continue;
    const at = zonedTimeToUtc(p.year, p.month, p.day, RUN_AT.hour, RUN_AT.minute, NY);
    if (at > now) return at;
  }
  return null;
}

export async function lastRuns(limit = 5) {
  const { rows } = await pool.query(
    `SELECT run_date, status, started_at, finished_at, summary
       FROM strategy_runs WHERE strategy = $1
      ORDER BY run_date DESC LIMIT $2`,
    [TREND_STRATEGY, limit],
  );
  return rows;
}

/**
 * Today's rebalance: sell holdings that closed below their average, buy
 * stocks that closed above it and aren't held. Runs at most once per New
 * York date (strategy_runs primary key). A run that failed is retried up
 * to three times; that is safe because held stocks are never bought twice
 * and exits only sell what is held.
 */
export async function runTrendDay(opts: { force?: boolean } = {}) {
  const date = nyDate();
  const claimed = await pool.query(
    `INSERT INTO strategy_runs (strategy, run_date) VALUES ($1, $2)
     ON CONFLICT (strategy, run_date) DO UPDATE
       SET started_at = now(), status = 'running', attempts = strategy_runs.attempts + 1
       WHERE strategy_runs.status = 'failed' AND strategy_runs.attempts < 3
     RETURNING run_date`,
    [TREND_STRATEGY, date],
  );
  if (!claimed.rowCount && !opts.force) return null;

  const summary = {
    asOf: "",
    above: 0,
    universe: 0,
    exits: [] as { symbol: string; ok: boolean; error?: string }[],
    entries: [] as { symbol: string; qty: number; ok: boolean; error?: string }[],
  };

  try {
    const state = await computeTrendState(true);
    summary.asOf = state.asOf;
    summary.universe = state.rows.length;
    summary.above = state.rows.filter((r) => r.above).length;
    const bySymbol = new Map(state.rows.map((r) => [r.symbol, r]));
    const universe = new Set(trendUniverse());

    /* Exits first, to free cash */
    const held = await heldPositions();
    for (const pos of held) {
      const row = bySymbol.get(pos.symbol);
      const keep = universe.has(pos.symbol) && row?.above;
      if (keep || (!row && universe.has(pos.symbol))) continue; // no data: hold
      const price = await referencePrice(pos.symbol, row?.close ?? Number(pos.entry_price));
      const res = await closeTrade(Number(pos.id), universe.has(pos.symbol) ? "TREND_EXIT" : "DIVEST", price);
      summary.exits.push({ symbol: pos.symbol, ok: res.success, error: res.success ? undefined : res.error });
    }

    /* Entries, sized at account value / universe size */
    const stillHeld = new Set((await heldPositions()).map((p) => p.symbol));
    const account = await primaryAdapter().getAccount();
    const accountGbp = account.currency === "GBP" ? account.totalValue : await convert(account.totalValue, account.currency, "GBP");
    const slotGbp = accountGbp / Math.max(1, universe.size);
    const slotUsd = await convert(slotGbp, "GBP", "USD");

    for (const row of state.rows) {
      if (!row.above || stillHeld.has(row.symbol)) continue;
      const price = await referencePrice(row.symbol, row.close);
      const qty = Math.floor((slotUsd / price) * 100) / 100;
      if (!(qty > 0) || qty * price < 1) {
        summary.entries.push({ symbol: row.symbol, qty, ok: false, error: "SLOT_TOO_SMALL" });
        continue;
      }
      const res = await executeTradeIntent({
        signalId: TREND_STRATEGY,
        symbol: row.symbol,
        qty,
        side: "BUY",
        rawSl: null,
        entryPrice: price,
        strategy: TREND_STRATEGY,
      });
      summary.entries.push({ symbol: row.symbol, qty, ok: res.success, error: res.success ? undefined : res.error });
    }

    const failed = [...summary.exits, ...summary.entries].filter((x) => !x.ok && x.error !== "SLOT_TOO_SMALL");
    await pool.query(
      `UPDATE strategy_runs SET finished_at = now(), status = $3, summary = $4
        WHERE strategy = $1 AND run_date = $2`,
      [TREND_STRATEGY, date, failed.length ? "failed" : "done", JSON.stringify(summary)],
    );
    console.log("[TREND_200] run", { date, ...summary, exits: summary.exits.length, entries: summary.entries.length, failed: failed.length });
    return summary;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    g().lastError = message;
    await pool.query(
      `UPDATE strategy_runs SET finished_at = now(), status = 'failed', summary = $3
        WHERE strategy = $1 AND run_date = $2`,
      [TREND_STRATEGY, date, JSON.stringify({ ...summary, error: message })],
    );
    console.error("[TREND_200] run failed", message);
    return summary;
  }
}

async function tick() {
  const s = g();
  if (s.running) return;
  const now = Date.now();
  const p = zonedParts(now, NY);
  const minutes = p.hour * 60 + p.minute;
  if (p.weekday < 1 || p.weekday > 5) return;
  if (minutes < RUN_AT.hour * 60 + RUN_AT.minute || minutes > LAST_ENTRY.hour * 60 + LAST_ENTRY.minute) return;

  s.running = true;
  try {
    if (!marketOpenNow()) return; // holiday or early close: try again next minute
    if (!(await automationEnabled())) return;
    await runTrendDay();
  } catch (err) {
    s.lastError = err instanceof Error ? err.message : String(err);
    console.error("[TREND_200] tick failed", s.lastError);
  } finally {
    s.running = false;
  }
}

export function startTrendScheduler() {
  const s = g();
  if (s.timer) return;
  s.timer = setInterval(() => void tick(), 60_000);
  void tick();
  console.log("[TREND_200] scheduler started", { nextRunAt: new Date(nextRunAt() ?? 0).toISOString() });
}

export function trendSchedulerStatus() {
  const s = g();
  return { scheduled: Boolean(s.timer), lastError: s.lastError, nextRunAt: nextRunAt() };
}

/** Make sure the adapter for a stock is the broker one (for the status API) */
export function trendBroker() {
  const universe = trendUniverse();
  return universe.length ? getExecutionAdapter(universe[0]).id : null;
}
