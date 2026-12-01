import { pool } from "@/lib/db";
import { HALAAL_WHITELIST, type WhitelistEntry } from "@/lib/compliance/halaalWhitelist";
import { zonedParts, zonedTimeToUtc, isSessionOpen, type SessionId } from "@/lib/market/sessions";
import { primaryAdapter } from "@/lib/execution/router";
import { resolveSymbol, resolverStatus } from "@/lib/execution/adapters/trading212/instrumentResolver";
import { convert } from "@/lib/marketData/fx";
import { getQuote } from "@/lib/marketData/quotes";
import { cachedHistory, eodhdConfigured, eodhdTicker, eodhdUsage, refreshHistory } from "@/lib/marketData/eodhd";
import { closeTrade, executeTradeIntent } from "@/lib/trading/automation/executionHelpers";

/**
 * Trend 200 (daily, long-only, halaal whitelist)
 * -------------------------------------------------
 * Hold each whitelisted stock or ETF while its last close is above its
 * 200-day average; sell when it closes below. Decided on the previous
 * session's close and traded once a day shortly after that market opens.
 * No stops, no leverage.
 *
 * Two legs share one account. Every position is sized at
 *   account value / (US universe + UK/EU universe)
 * so the legs together can never ask for more than the account holds.
 *
 *   US     31 US stocks · Alpaca daily bars · 09:40 New York
 *   UK/EU  18 London/European lines · EODHD daily bars · 08:10 London
 *
 * The US leg was backtested (scripts/research.ts). The UK/EU leg runs on
 * the same rule without a long backtest: EODHD's free tier holds one
 * year of history, enough for the signal but not for a test.
 */

const SMA_DAYS = 200;

export type LegId = "TREND_200" | "TREND_200_EU";

export type TrendRow = {
  symbol: string;
  close: number;
  sma200: number;
  distancePct: number;
  above: boolean;
  /** Buy only on a close above this (200-day average + band) */
  buyLevel: number;
  /** Once held, sell only on a close below this (200-day average − band) */
  sellLevel: number;
  asOf: string;
  currency: string;
};

/**
 * Buffer band around the 200-day average, in percent (OMEGA_TREND_BAND_PCT,
 * default 2). Stocks hugging the line were bought and sold every few days;
 * in the 2019–2026 backtest a ±2% band cut those whipsaws from 533 to 91
 * and lifted the return (npm run trend-buffer). 0 restores the plain rule.
 */
export function trendBandPct() {
  const n = Number(process.env.OMEGA_TREND_BAND_PCT ?? 2);
  return Number.isFinite(n) && n >= 0 && n < 20 ? n : 2;
}

export type TrendState = { asOf: string; rows: TrendRow[]; computedAt: number; missing: string[] };

type Leg = {
  id: LegId;
  label: string;
  timeZone: string;
  session: SessionId;
  runAt: { hour: number; minute: number };
  lastEntry: { hour: number; minute: number };
  /** Symbol whose broker schedule says whether this market is open today */
  probe: string;
  enabled: () => boolean;
  universe: () => WhitelistEntry[];
  closes: (entries: WhitelistEntry[]) => Promise<Map<string, { date: string; close: number }[]>>;
  referencePrice: (entry: WhitelistEntry, lastClose: number) => Promise<number>;
};

/* ---------- helpers ---------- */

export function localDate(ms: number, timeZone: string) {
  const p = zonedParts(ms, timeZone);
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

/** The most recent weekday strictly before `date` (YYYY-MM-DD) */
export function previousWeekday(date: string) {
  let ms = Date.parse(`${date}T12:00:00Z`) - 86_400_000;
  while ([0, 6].includes(new Date(ms).getUTCDay())) ms -= 86_400_000;
  return new Date(ms).toISOString().slice(0, 10);
}

/* ---------- US leg: Alpaca daily bars ---------- */

async function alpacaDailyCloses(entries: WhitelistEntry[]) {
  const key = process.env.ALPACA_DATA_KEY ?? process.env.ALPACA_PAPER_API_KEY;
  const secret = process.env.ALPACA_DATA_SECRET ?? process.env.ALPACA_PAPER_SECRET_KEY;
  if (!key || !secret) throw new Error("Alpaca data keys missing");
  const headers = { "APCA-API-KEY-ID": key.trim(), "APCA-API-SECRET-KEY": secret.trim() };

  const today = localDate(Date.now(), "America/New_York");
  const out = new Map<string, { date: string; close: number }[]>(entries.map((e) => [e.symbol, []]));
  let pageToken: string | null = null;
  do {
    const params = new URLSearchParams({
      symbols: entries.map((e) => e.symbol).join(","),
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
        const date = localDate(Date.parse(b.t) + 12 * 3_600_000, "America/New_York");
        if (date < today && Number.isFinite(b.c)) list?.push({ date, close: b.c });
      }
    }
    pageToken = data.next_page_token ?? null;
  } while (pageToken);
  return out;
}

const US_LEG: Leg = {
  id: "TREND_200",
  label: "US",
  timeZone: "America/New_York",
  session: "US",
  runAt: { hour: 9, minute: 40 },
  lastEntry: { hour: 15, minute: 30 },
  probe: "AAPL",
  enabled: () => process.env.OMEGA_DAILY_TREND?.trim().toLowerCase() !== "false",
  universe: () => HALAAL_WHITELIST.filter((e) => e.region === "US" && e.enabled && e.assetClass === "equity"),
  closes: alpacaDailyCloses,
  referencePrice: async (entry, lastClose) => {
    try {
      return (await getQuote(entry.symbol, "stock")).price;
    } catch {
      return lastClose;
    }
  },
};

/* ---------- UK/EU leg: EODHD daily bars (cache only) ---------- */

// IGLN is the USD line of the same gold ETC as SGLN (keep the GBP line,
// no FX fee). Trading 212 only offers Novo Nordisk as the US ADR, which
// trades in New York hours, so it doesn't belong in a London-morning run.
// Trading 212 doesn't offer Roche. ISUS and ISWD are left out because
// EODHD prices their LSE line in a different unit from the USD line
// Trading 212 trades, which would mis-size orders; their holdings largely
// overlap the US leg anyway. That leaves 18 lines, inside the EODHD free
// tier's 20 calls a day.
const EU_EXCLUDE = new Set(["IGLN", "NVO", "ROG", "ISUS", "ISWD"]);

function euUniverse() {
  const resolverReady = resolverStatus().resolved > 0;
  return HALAAL_WHITELIST.filter(
    (e) =>
      ["UK", "EU", "GOLD"].includes(e.region) &&
      e.enabled &&
      !EU_EXCLUDE.has(e.symbol) &&
      eodhdTicker(e) !== null &&
      // Once the broker's instrument list is loaded, skip what it doesn't offer (Roche).
      (!resolverReady || resolveSymbol(e.symbol) !== null),
  );
}

async function eodhdCloses(entries: WhitelistEntry[]) {
  const out = new Map<string, { date: string; close: number }[]>();
  for (const e of entries) {
    const ticker = eodhdTicker(e);
    if (!ticker) continue;
    out.set(e.symbol, (await cachedHistory(ticker)).map((b) => ({ date: b.date, close: b.close })));
  }
  return out;
}

const EU_LEG: Leg = {
  id: "TREND_200_EU",
  label: "UK & EU",
  timeZone: "Europe/London",
  session: "UK",
  runAt: { hour: 8, minute: 10 },
  lastEntry: { hour: 16, minute: 0 },
  probe: "AZN",
  enabled: () => eodhdConfigured() && process.env.OMEGA_DAILY_TREND_EU?.trim().toLowerCase() !== "false",
  universe: euUniverse,
  closes: eodhdCloses,
  // No free intraday feed for these lines: size from the last close; the
  // broker's fill price is what gets recorded.
  referencePrice: async (_entry, lastClose) => lastClose,
};

// In the order they run each day (London morning, then New York).
export const LEGS: Leg[] = [EU_LEG, US_LEG];
const legById = (id: LegId) => LEGS.find((l) => l.id === id)!;

/** Every position is sized against the combined universe of enabled legs */
function totalSlots() {
  return LEGS.filter((l) => l.enabled()).reduce((n, l) => n + l.universe().length, 0);
}

/* ---------- state ---------- */

type LegRuntime = { state: TrendState | null; running: boolean; lastError: string | null };

declare global {
  var __OMEGA_TREND__:
    | { legs: Partial<Record<LegId, LegRuntime>>; timer: NodeJS.Timeout | null; refreshing: boolean }
    | undefined;
}

function g() {
  globalThis.__OMEGA_TREND__ ??= { legs: {}, timer: null, refreshing: false };
  return globalThis.__OMEGA_TREND__;
}

function runtime(id: LegId): LegRuntime {
  const s = g();
  s.legs[id] ??= { state: null, running: false, lastError: null };
  return s.legs[id]!;
}

/** Distance from the 200-day average per instrument, cached for an hour */
export async function computeTrendState(id: LegId, force = false): Promise<TrendState> {
  const rt = runtime(id);
  if (!force && rt.state && Date.now() - rt.state.computedAt < 3_600_000) return rt.state;

  const leg = legById(id);
  const entries = leg.universe();
  const closes = await leg.closes(entries);
  const rows: TrendRow[] = [];
  const missing: string[] = [];
  let asOf = "";

  for (const e of entries) {
    const list = closes.get(e.symbol) ?? [];
    if (list.length < SMA_DAYS) {
      missing.push(e.symbol);
      continue;
    }
    const window = list.slice(-SMA_DAYS);
    const sma200 = window.reduce((a, b) => a + b.close, 0) / SMA_DAYS;
    const last = list[list.length - 1];
    asOf = last.date > asOf ? last.date : asOf;
    rows.push({
      symbol: e.symbol,
      close: last.close,
      sma200,
      distancePct: (last.close / sma200 - 1) * 100,
      above: last.close > sma200,
      buyLevel: sma200 * (1 + trendBandPct() / 100),
      sellLevel: sma200 * (1 - trendBandPct() / 100),
      asOf: last.date,
      currency: e.exchange.currency,
    });
  }
  rows.sort((a, b) => b.distancePct - a.distancePct);
  rt.state = { asOf, rows, computedAt: Date.now(), missing };
  return rt.state;
}

async function automationEnabled() {
  const { rows } = await pool.query(`SELECT enabled FROM automation_state LIMIT 1`);
  return Boolean(rows[0]?.enabled);
}

async function heldPositions(id: LegId) {
  const { rows } = await pool.query<{ id: string; symbol: string; qty: string; entry_price: string }>(
    `SELECT id, symbol, qty, entry_price FROM paper_trades
      WHERE strategy = $1 AND is_closed = false`,
    [id],
  );
  return rows;
}

function marketOpenNow(leg: Leg) {
  return primaryAdapter().instrumentStatus(leg.probe).sessionOpen ?? isSessionOpen(leg.session);
}

export function nextRunAt(id: LegId, now = Date.now()) {
  const leg = legById(id);
  for (let d = 0; d < 8; d++) {
    const p = zonedParts(now + d * 86_400_000, leg.timeZone);
    if (p.weekday < 1 || p.weekday > 5) continue;
    const at = zonedTimeToUtc(p.year, p.month, p.day, leg.runAt.hour, leg.runAt.minute, leg.timeZone);
    if (at > now) return at;
  }
  return null;
}

export async function lastRuns(id: LegId, limit = 5) {
  const { rows } = await pool.query(
    `SELECT run_date, status, started_at, finished_at, summary
       FROM strategy_runs WHERE strategy = $1
      ORDER BY run_date DESC LIMIT $2`,
    [id, limit],
  );
  return rows;
}

/**
 * One leg's daily rebalance: sell holdings that closed below their
 * average, buy instruments that closed above it and aren't held. At most
 * once per local date (strategy_runs primary key); a failed run is retried,
 * at least 5 minutes apart and up to six times, which is safe because held instruments are never
 * bought twice and exits only sell what is held.
 */
export async function runTrendDay(id: LegId, opts: { force?: boolean } = {}) {
  const leg = legById(id);
  const date = localDate(Date.now(), leg.timeZone);
  const claimed = await pool.query(
    `INSERT INTO strategy_runs (strategy, run_date) VALUES ($1, $2)
     ON CONFLICT (strategy, run_date) DO UPDATE
       SET started_at = now(), status = 'running', attempts = strategy_runs.attempts + 1
       WHERE strategy_runs.status = 'failed' AND strategy_runs.attempts < 6
         AND strategy_runs.finished_at < now() - interval '5 minutes'
     RETURNING run_date`,
    [id, date],
  );
  if (!claimed.rowCount && !opts.force) return null;

  const summary = {
    asOf: "",
    above: 0,
    universe: 0,
    missing: [] as string[],
    stale: [] as string[],
    exits: [] as { symbol: string; ok: boolean; error?: string }[],
    entries: [] as { symbol: string; qty: number; ok: boolean; error?: string }[],
  };

  // A retry only sees what is still to do; keep what earlier attempts
  // today already bought or sold so the run summary covers the whole day.
  const prior = await pool.query<{ summary: Partial<typeof summary> | null }>(
    `SELECT summary FROM strategy_runs WHERE strategy = $1 AND run_date = $2`,
    [id, date],
  );
  const done = prior.rows[0]?.summary;
  summary.exits.push(...(done?.exits ?? []).filter((x) => x.ok));
  summary.entries.push(...(done?.entries ?? []).filter((x) => x.ok));

  try {
    const state = await computeTrendState(id, true);
    const needThrough = previousWeekday(date);
    // A close older than the previous weekday means the data didn't update
    // (or it was a local holiday): don't act on it.
    const fresh = state.rows.filter((r) => r.asOf >= previousWeekday(needThrough));
    summary.stale = state.rows.filter((r) => !fresh.includes(r)).map((r) => r.symbol);
    summary.missing = state.missing;
    summary.asOf = state.asOf;
    summary.universe = state.rows.length;
    summary.above = state.rows.filter((r) => r.above).length;
    const bySymbol = new Map(fresh.map((r) => [r.symbol, r]));
    const universe = new Map(leg.universe().map((e) => [e.symbol, e]));

    /* Exits first, to free cash */
    for (const pos of await heldPositions(id)) {
      const row = bySymbol.get(pos.symbol);
      const inUniverse = universe.has(pos.symbol);
      // Hold until a close below the lower band (or while there's no fresh data).
      if (inUniverse && (!row || row.close >= row.sellLevel)) continue;
      const entry = universe.get(pos.symbol);
      const price = entry ? await leg.referencePrice(entry, row?.close ?? Number(pos.entry_price)) : Number(pos.entry_price);
      const res = await closeTrade(Number(pos.id), inUniverse ? "TREND_EXIT" : "DIVEST", price);
      summary.exits.push({ symbol: pos.symbol, ok: res.success, error: res.success ? undefined : res.error });
    }

    /* Entries */
    const stillHeld = new Set((await heldPositions(id)).map((p) => p.symbol));
    const account = await primaryAdapter().getAccount();
    const accountGbp =
      account.currency === "GBP" ? account.totalValue : await convert(account.totalValue, account.currency, "GBP");
    const slotGbp = accountGbp / Math.max(1, totalSlots());

    for (const row of fresh) {
      if (row.close <= row.buyLevel || stillHeld.has(row.symbol)) continue;
      const entry = universe.get(row.symbol);
      if (!entry) continue;
      const price = await leg.referencePrice(entry, row.close);
      const slotLocal = await convert(slotGbp, "GBP", entry.exchange.currency);
      const qty = Math.floor((slotLocal / price) * 100) / 100;
      if (!(qty > 0)) {
        summary.entries.push({ symbol: row.symbol, qty, ok: false, error: "SLOT_TOO_SMALL" });
        continue;
      }
      const res = await executeTradeIntent({
        signalId: id,
        symbol: row.symbol,
        qty,
        side: "BUY",
        rawSl: null,
        entryPrice: price,
        strategy: id,
      });
      summary.entries.push({ symbol: row.symbol, qty, ok: res.success, error: res.success ? undefined : res.error });
    }

    const failed = [...summary.exits, ...summary.entries].filter((x) => !x.ok && x.error !== "SLOT_TOO_SMALL");
    await pool.query(
      `UPDATE strategy_runs SET finished_at = now(), status = $3, summary = $4
        WHERE strategy = $1 AND run_date = $2`,
      [id, date, failed.length ? "failed" : "done", JSON.stringify(summary)],
    );
    console.log(`[${id}] run`, {
      date,
      asOf: summary.asOf,
      above: summary.above,
      exits: summary.exits.length,
      entries: summary.entries.length,
      failed: failed.length,
      stale: summary.stale,
    });
    return summary;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    runtime(id).lastError = message;
    await pool.query(
      `UPDATE strategy_runs SET finished_at = now(), status = 'failed', summary = $3
        WHERE strategy = $1 AND run_date = $2`,
      [id, date, JSON.stringify({ ...summary, error: message })],
    );
    console.error(`[${id}] run failed`, message);
    return summary;
  }
}

/* ---------- EODHD refresh (UK/EU closes) ---------- */

/**
 * Pull any missing daily closes for the UK/EU leg, one EODHD call per
 * instrument that's behind, within the daily call budget.
 */
export async function refreshEuData(needThrough: string) {
  const s = g();
  if (s.refreshing || !EU_LEG.enabled()) return null;
  // Wait for the broker instrument list so nothing unofficial wastes a call.
  if (resolverStatus().resolved === 0 && process.env.T212_API_KEY) return null;
  s.refreshing = true;
  const result = { called: 0, errors: [] as string[] };
  try {
    for (const e of EU_LEG.universe()) {
      const ticker = eodhdTicker(e);
      if (!ticker) continue;
      const r = await refreshHistory(ticker, needThrough);
      if (r.called) result.called++;
      if (r.error) {
        result.errors.push(r.error);
        if (r.error.includes("budget")) break;
      }
    }
    if (result.called) {
      runtime("TREND_200_EU").state = null;
      console.log("[TREND_200_EU] data refresh", { needThrough, ...result, usage: await eodhdUsage() });
    }
    return result;
  } finally {
    s.refreshing = false;
  }
}

/* ---------- scheduler ---------- */

async function tickLeg(leg: Leg) {
  const rt = runtime(leg.id);
  if (rt.running || !leg.enabled()) return;
  const p = zonedParts(Date.now(), leg.timeZone);
  const minutes = p.hour * 60 + p.minute;
  if (p.weekday < 1 || p.weekday > 5) return;
  if (minutes < leg.runAt.hour * 60 + leg.runAt.minute || minutes > leg.lastEntry.hour * 60 + leg.lastEntry.minute) return;

  rt.running = true;
  try {
    if (!marketOpenNow(leg)) return; // holiday: try again next minute
    if (!(await automationEnabled())) return;
    if (leg.id === "TREND_200_EU") {
      // Catch up on yesterday's closes if last night's refresh missed any.
      await refreshEuData(previousWeekday(localDate(Date.now(), leg.timeZone)));
    }
    await runTrendDay(leg.id);
  } catch (err) {
    rt.lastError = err instanceof Error ? err.message : String(err);
    console.error(`[${leg.id}] tick failed`, rt.lastError);
  } finally {
    rt.running = false;
  }
}

async function tickRefresh() {
  // Weekday evenings after the European closes, when EODHD has the day.
  const p = zonedParts(Date.now(), "Europe/London");
  if (p.weekday < 1 || p.weekday > 5 || p.hour !== 22 || p.minute < 30) return;
  await refreshEuData(localDate(Date.now(), "Europe/London"));
}

async function tick() {
  for (const leg of LEGS) await tickLeg(leg);
  await tickRefresh().catch((err) => console.error("[TREND_200_EU] refresh failed", err));
}

export function startTrendScheduler() {
  const s = g();
  if (s.timer) return;
  s.timer = setInterval(() => void tick(), 60_000);
  void tick();
  console.log("[TREND_200] scheduler started", {
    legs: LEGS.filter((l) => l.enabled()).map((l) => ({
      id: l.id,
      universe: l.universe().length,
      nextRunAt: new Date(nextRunAt(l.id) ?? 0).toISOString(),
    })),
  });
}

export function legStatus(id: LegId) {
  const leg = legById(id);
  const rt = runtime(id);
  return {
    id,
    label: leg.label,
    enabled: leg.enabled(),
    scheduled: Boolean(g().timer),
    lastError: rt.lastError,
    nextRunAt: nextRunAt(id),
    universe: leg.universe().length,
    totalSlots: totalSlots(),
    bandPct: trendBandPct(),
  };
}
