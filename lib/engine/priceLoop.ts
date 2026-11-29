import { getPriceProvider } from "@/lib/prices/provider";
import type { Candle } from "@/types/trade";
import { runStructureCheck } from "@/lib/strategies/marketStructure";
import { riskGate } from "@/lib/trading/risk/riskGate";
import { pool } from "@/lib/db";
import { runExitWatcher } from "./exitWatcher";
import { executeTradeIntent } from "@/lib/trading/automation/executionHelpers";
import type { OrderSide } from "@/lib/execution/types";
import {
  estimateSpread,
  executableEntryPrice,
} from "@/lib/market/executionCosts";
import {
  ACTIVE_SYMBOLS,
  SYMBOL_CONFIG,
  bpsOf,
  type SymbolConfig,
} from "@/lib/trading/config/symbolConfig";
import { RISK_CONFIG } from "@/lib/trading/config/riskConfig";
import { SESSION_DEFS, getSessionStatus, zonedParts } from "@/lib/market/sessions";
import { getWhitelistEntry } from "@/lib/compliance/halalWhitelist";
import { getExecutionAdapter } from "@/lib/execution/router";
import { fxRate } from "@/lib/marketData/fx";
import { kronosShadow } from "@/lib/shadow/kronos";

import type { PoolClient } from "pg";

let engineLockClient: PoolClient | null = null;

/* ---------------------------------------
ENGINE CONFIG
---------------------------------------- */

const ENGINE = {
  testMode: String(process.env.OMEGA_TEST_MODE).toLowerCase() === "true",

  spikeMultiplier: 3,

  paperAccountEquity: RISK_CONFIG.initialEquity,

  riskPerTrade: RISK_CONFIG.riskPerTrade,

  // Was 2: with completed-bar filtering that left signals 2–3 minutes late.
  apiFetchEveryNMinutes: Math.max(
    1,
    Number.parseInt(process.env.OMEGA_FETCH_EVERY_MINUTES ?? "1", 10) || 1,
  ),

  // Wake a few seconds after the minute so the provider has published the
  // bar that just closed (waking at +50ms usually found the previous one).
  candleSettleMs: Math.max(
    0,
    Number.parseInt(process.env.OMEGA_CANDLE_SETTLE_MS ?? "3000", 10) || 0,
  ),

  lateBarRetryMs: 5_000,

  lockTimeoutMs: 15_000,

  engineLockKey: 999001,

  entryLockKey: 424242,

  automationCheckMs: 10000,

  heartbeatMs: 60_000,

  symbolConcurrency: Math.max(
    1,
    Number.parseInt(process.env.OMEGA_SYMBOL_CONCURRENCY ?? "3", 10) || 3,
  ),
} as const;

/* ---------------------------------------
ENGINE STATE
---------------------------------------- */

let running = false;

declare global {
  var __OMEGA_PRICE_LOOP_ID__: number | undefined;
  var __OMEGA_ENGINE_RUNNING__: boolean | undefined;
}

function nextLoopId() {
  const id = (globalThis.__OMEGA_PRICE_LOOP_ID__ ?? 0) + 1;
  globalThis.__OMEGA_PRICE_LOOP_ID__ = id;
  return id;
}

function currentLoopId() {
  return globalThis.__OMEGA_PRICE_LOOP_ID__ ?? 0;
}

/* ---------------------------------------
TYPES
---------------------------------------- */

type SymbolRuntime = {
  config: SymbolConfig;
  provider: ReturnType<typeof getPriceProvider>;
  lastCandleMinute: number | null;
  lastFetchBucket: number | null;
  lastSessionClosedLog: number | null;
};

type RuntimeMap = Map<string, SymbolRuntime>;

/* ---------------------------------------
UTILS
---------------------------------------- */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Promise.allSettled with at most `limit` tasks in flight, results in order */
async function settleWithLimit<T, R>(
  items: T[],
  limit: number,
  task: (item: T) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  const results: PromiseSettledResult<R>[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      try {
        results[i] = { status: "fulfilled", value: await task(items[i]) };
      } catch (reason) {
        results[i] = { status: "rejected", reason };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

async function interruptibleSleep(ms: number, loopId: number) {
  const step = 1000;
  let waited = 0;

  while (running && currentLoopId() === loopId && waited < ms) {
    const remaining = ms - waited;
    const chunk = Math.min(step, remaining);
    await sleep(chunk);
    waited += chunk;
  }
}

function msUntilNextMinute() {
  const now = Date.now();
  return 60000 - (now % 60000) + ENGINE.candleSettleMs;
}

function minuteBucket(ts: number) {
  return Math.floor(ts / 60000);
}

function fetchBucket(ts: number) {
  const intervalMs = ENGINE.apiFetchEveryNMinutes * 60000;
  return Math.floor(ts / intervalMs);
}

function avgAbsReturnPct(values: number[]) {
  let sum = 0;
  let count = 0;

  for (let i = 1; i < values.length; i++) {
    const a = values[i - 1];
    const b = values[i];

    if (a > 0 && Number.isFinite(a) && Number.isFinite(b)) {
      sum += Math.abs(b - a) / a;
      count++;
    }
  }

  return count ? sum / count : 0;
}

function calculateEMA(values: number[], period: number) {
  if (values.length < period) return null;

  const k = 2 / (period + 1);
  let ema = values.slice(0, period).reduce((a, b) => a + b, 0) / period;

  for (let i = period; i < values.length; i++) {
    ema = values[i] * k + ema * (1 - k);
  }

  return ema;
}

function sessionOpen(config: SymbolConfig) {
  return getSessionStatus(config.session).open;
}

/** Inside the session and clear of the opening and closing auctions */
function entryWindowOpen(config: SymbolConfig) {
  if (!sessionOpen(config)) return false;
  const def = SESSION_DEFS[config.session];
  const p = zonedParts(Date.now(), def.timeZone);
  const minutes = p.hour * 60 + p.minute;
  const open = def.open[0] * 60 + def.open[1];
  const close = def.close[0] * 60 + def.close[1];
  return minutes - open >= config.skipOpenMinutes && close - minutes >= config.skipCloseMinutes;
}

/* ---------------------------------------
WEEKEND GUARD
---------------------------------------- */

function isWeekend(): boolean {
  const day = new Date().getUTCDay();
  return day === 0 || day === 6;
}

function rangeBps(values: number[]) {
  const last = values[values.length - 1];
  return bpsOf(Math.max(...values) - Math.min(...values), last);
}

function newsSpike(values: number[], config: SymbolConfig) {
  return rangeBps(values.slice(-config.newsLookback)) >= config.newsSpikeBps;
}

/**
 * Shares to buy: the risk budget over the stop distance, capped by cash
 * and by the per-position limit. Spot only, so the position can never be
 * larger than the cash that pays for it.
 */
async function calculateShares(params: {
  symbol: string;
  entry: number;
  stop: number;
  config: SymbolConfig;
  accountEquity: number;
}) {
  const { symbol, entry, stop, config, accountEquity } = params;
  const stopDist = Math.abs(entry - stop);
  if (!(stopDist > 0) || !(entry > 0)) return { shares: 0, limitedBy: "invalid" };

  const currency = getWhitelistEntry(symbol)?.exchange.currency ?? "USD";
  const gbpToLine = currency === "GBP" ? 1 : await fxRate("GBP", currency);

  const account = await getExecutionAdapter(symbol).getAccount();
  const accountToLine = account.currency === currency ? 1 : await fxRate(account.currency, currency);

  const byRisk = (accountEquity * ENGINE.riskPerTrade * gbpToLine) / stopDist;
  const byCash = (account.cashAvailable * accountToLine * 0.98) / entry;
  const byPosition = (accountEquity * config.maxPositionPct * gbpToLine) / entry;

  const caps = { risk: byRisk, cash: byCash, position: byPosition };
  const [limitedBy, raw] = Object.entries(caps).sort((a, b) => a[1] - b[1])[0];

  // Round down to the instrument's quantity precision (the broker
  // adapter floors again to its exact step size).
  const scale = 10 ** config.qtyDecimals;
  return { shares: Math.floor(raw * scale) / scale, limitedBy };
}

async function accountEquity() {
  const { rows } = await pool.query(`
    SELECT $1::numeric + COALESCE(SUM(realised_pl), 0) AS equity
    FROM paper_trades
    WHERE is_closed = true
  `, [ENGINE.paperAccountEquity]);

  const equity = Number(rows[0]?.equity);
  return Number.isFinite(equity) && equity > 0
    ? equity
    : ENGINE.paperAccountEquity;
}

async function activeEventBlackout(symbol: string) {
  // Equities react to their home market's macro releases (CPI, FOMC, NFP...).
  const currencies = [getWhitelistEntry(symbol)?.exchange.currency ?? "USD"];
  const { rows } = await pool.query(
    `
    SELECT title, starts_at, ends_at
    FROM market_events
    WHERE enabled = true
      AND impact = 'HIGH'
      AND currency = ANY($1::text[])
      AND NOW() BETWEEN starts_at - INTERVAL '15 minutes'
                    AND ends_at + INTERVAL '15 minutes'
    ORDER BY starts_at ASC
    LIMIT 1
    `,
    [currencies],
  );

  return rows[0] ?? null;
}

function fmt(n: number, dp = 5) {
  return Number.isFinite(n) ? Number(n.toFixed(dp)) : n;
}

function minRequiredCandles(config: SymbolConfig) {
  return Math.max(
    config.emaPeriod + 1,
    config.regimeWindow,
    config.activationWindow,
    config.volWindow,
    config.rangeWindow,
    config.newsLookback,
    80,
  );
}

function buildRuntime(): RuntimeMap {
  const runtime: RuntimeMap = new Map();

  for (const symbol of ACTIVE_SYMBOLS) {
    const config = SYMBOL_CONFIG[symbol];

    if (!config) {
      throw new Error(`[ENGINE] unsupported symbol: ${symbol}`);
    }

    runtime.set(config.symbol, {
      config,
      provider: getPriceProvider(config.symbol, config.timeframe),
      lastCandleMinute: null,
      lastFetchBucket: null,
      lastSessionClosedLog: null,
    });
  }

  return runtime;
}

/* ---------------------------------------
ENGINE LOCK
---------------------------------------- */

async function acquireEngineLock() {
  const client = await pool.connect();

  try {
    const { rows } = await client.query(
      `SELECT pg_try_advisory_lock($1) AS locked`,
      [ENGINE.engineLockKey],
    );

    if (!rows[0]?.locked) {
      client.release();
      return false;
    }

    engineLockClient = client;
    return true;
  } catch (error) {
    client.release();
    throw error;
  }
}

async function releaseEngineLock() {
  const client = engineLockClient;
  engineLockClient = null;

  if (!client) return;

  try {
    await client.query(`SELECT pg_advisory_unlock($1)`, [ENGINE.engineLockKey]);
  } catch (error) {
    console.error("[ENGINE_UNLOCK_FAILED]", error);
  } finally {
    client.release();
  }
}

/* ---------------------------------------
AUTOMATION CHECK
---------------------------------------- */

/**
 * true/false from the DB; null when the DB can't be read. A transient DB
 * error used to read as "disabled" and silently stopped the engine.
 */
async function automationEnabled(): Promise<boolean | null> {
  try {
    const { rows } = await pool.query(`
      SELECT enabled
      FROM automation_state
      LIMIT 1
    `);

    return Boolean(rows[0]?.enabled);
  } catch (err) {
    console.error("[AUTOMATION_CHECK_FAILED]", err);
    return null;
  }
}

/* ---------------------------------------
TRADE STATE
---------------------------------------- */

async function hasOpenTrade(symbol: string): Promise<boolean> {
  const { rows } = await pool.query(
    `
    SELECT 1
    FROM paper_trades
    WHERE symbol = $1
      AND is_closed = false
    LIMIT 1
    `,
    [symbol],
  );

  return rows.length > 0;
}

/* ---------------------------------------
ENTRY LOCK
Serialises the open-trade check + execution block
across concurrent loop attempts.
---------------------------------------- */

async function withEntryLock<T>(fn: () => Promise<T>): Promise<T> {
  const client = await pool.connect();

  try {
    // Bounded wait: a stuck lock holder must not freeze the loop forever.
    await client.query(`SET lock_timeout = ${ENGINE.lockTimeoutMs}`);
    await client.query(`SELECT pg_advisory_lock($1)`, [ENGINE.entryLockKey]);
    return await fn();
  } finally {
    try {
      await client.query(`SELECT pg_advisory_unlock($1)`, [
        ENGINE.entryLockKey,
      ]);
    } catch (err) {
      console.error("[ENTRY_UNLOCK_FAILED]", err);
    }

    await client.query("RESET lock_timeout").catch(() => undefined);
    client.release();
  }
}

/* ---------------------------------------
SYMBOL PROCESSOR
---------------------------------------- */

type ProcessOutcome = "done" | "retry_late_bar";

async function processSymbol(
  runtime: SymbolRuntime,
  loopId: number,
): Promise<ProcessOutcome> {
  const outcome = await processSymbolInner(runtime, loopId);
  return outcome ?? "done";
}

async function processSymbolInner(
  runtime: SymbolRuntime,
  loopId: number,
): Promise<ProcessOutcome | void> {
  const { config, provider } = runtime;
  const symbol = config.symbol;

  if (!running || currentLoopId() !== loopId) return;

  if (!ENGINE.testMode && config.session !== "CRYPTO" && isWeekend()) {
    return;
  }

  const openTrade = await hasOpenTrade(symbol);

  if (!ENGINE.testMode && !openTrade && !entryWindowOpen(config)) {
    const nowBucket = Math.floor(Date.now() / 300000);

    if (runtime.lastSessionClosedLog !== nowBucket) {
      runtime.lastSessionClosedLog = nowBucket;

      console.log("[SKIP] outside entry window", {
        SYMBOL: symbol,
        SESSION: config.session,
      });
    }

    return;
  }

  const now = Date.now();
  const currentFetchBucket = openTrade ? minuteBucket(now) : fetchBucket(now);

  if (currentFetchBucket === runtime.lastFetchBucket) {
    return;
  }

  runtime.lastFetchBucket = currentFetchBucket;

  let candles: Candle[] = [];

  try {
    candles = await provider.fetchCandles();
  } catch (err) {
    console.error("[FETCH_FAILED]", {
      SYMBOL: symbol,
      err,
    });
    return;
  }

  if (!candles?.length) {
    console.log("[SKIP] no candles returned", {
      SYMBOL: symbol,
    });
    return;
  }

  const requiredCandles = minRequiredCandles(config);

  if (candles.length < requiredCandles) {
    console.log("[SKIP] insufficient candles", {
      SYMBOL: symbol,
      received: candles.length,
      required: requiredCandles,
    });
    return;
  }

  const latestRaw = candles[candles.length - 1];

  const latestAgeMs = Date.now() - Number(latestRaw.timestamp);
  const maxCandleAgeMs = Number.parseInt(config.timeframe, 10) * 3 * 60_000;
  if (!Number.isFinite(latestAgeMs) || latestAgeMs > maxCandleAgeMs) {
    console.log("[SKIP] stale market data", {
      SYMBOL: symbol,
      AGE_MS: latestAgeMs,
    });
    return;
  }

  const latest = {
    ...latestRaw,
    symbol,
  } as Candle;

  const minute = minuteBucket(Number(latest.timestamp));

  if (minute === runtime.lastCandleMinute) {
    // Provider hasn't published the bar that just closed yet: retry
    // shortly instead of waiting for the next fetch bucket.
    const intervalMs = Number.parseInt(config.timeframe, 10) * 60_000;
    const expected = minuteBucket(Math.floor(Date.now() / intervalMs) * intervalMs - intervalMs);
    if (minute < expected && sessionOpen(config) && Date.now() % 60_000 < 15_000) {
      runtime.lastFetchBucket = null;
      return "retry_late_bar";
    }
    return;
  }
  runtime.lastCandleMinute = minute;

  // Shadow only: logs a Kronos forecast, never feeds the decision below.
  kronosShadow(symbol, config.timeframe, candles);

  const price = Number(latest.close);
  const spread = estimateSpread(latest, candles, config);
  const halfSpreadPrice = (price * spread.bps) / 20_000;
  const executionCandle: Candle = {
    ...latest,
    bid: price - halfSpreadPrice,
    ask: price + halfSpreadPrice,
  };

  console.log("[NEW_CANDLE]", {
    SYMBOL: symbol,
    TIMEFRAME: config.timeframe,
    CLOSE: fmt(price),
    SPREAD_BPS: fmt(spread.bps, 2),
    SPREAD_SOURCE: spread.source,
    OPEN_TRADE: openTrade,
  });

  if (!Number.isFinite(price)) {
    console.log("[SKIP] invalid candle price", {
      SYMBOL: symbol,
    });
    return;
  }

  const exited = await runExitWatcher(executionCandle);
  if (exited) return;

  if (openTrade) {
    return;
  }

  if (!ENGINE.testMode && spread.bps > config.maxSpreadBps) {
    console.log("[SKIP] spread too wide", {
      SYMBOL: symbol,
      spreadBps: fmt(spread.bps, 2),
      maxSpreadBps: config.maxSpreadBps,
    });
    return;
  }

  if (!ENGINE.testMode) {
    const event = await activeEventBlackout(symbol);
    if (event) {
      console.log("[SKIP] high-impact event blackout", {
        SYMBOL: symbol,
        EVENT: event.title,
        STARTS_AT: event.starts_at,
        ENDS_AT: event.ends_at,
      });
      return;
    }
  }

  const closes = candles
    .map((c) => Number(c.close))
    .filter((v): v is number => Number.isFinite(v));

  if (closes.length < requiredCandles) {
    console.log("[SKIP] insufficient valid closes", {
      SYMBOL: symbol,
    });
    return;
  }

  if (!ENGINE.testMode) {
    const activationRange = rangeBps(closes.slice(-config.activationWindow));

    if (activationRange < config.minActivationRangeBps) {
      console.log("[SKIP] activation range not active", {
        SYMBOL: symbol,
        activationRangeBps: fmt(activationRange, 2),
        requiredBps: config.minActivationRangeBps,
      });
      return;
    }

    if (newsSpike(closes, config)) {
      console.log("[SKIP] news spike", {
        SYMBOL: symbol,
      });
      return;
    }

    const regimeVol = avgAbsReturnPct(closes.slice(-config.regimeWindow));

    if (regimeVol < config.regimeMinPct) {
      console.log("[SKIP] low volatility regime", {
        SYMBOL: symbol,
        regimeVol,
        required: config.regimeMinPct,
      });
      return;
    }

    const vol = avgAbsReturnPct(closes.slice(-config.volWindow));

    if (vol < config.minVolPct) {
      console.log("[SKIP] short volatility too low", {
        SYMBOL: symbol,
        vol,
        required: config.minVolPct,
      });
      return;
    }

    const prev = closes[closes.length - 2];
    const last = closes[closes.length - 1];
    const move = Math.abs(last - prev) / prev;

    if (move > vol * ENGINE.spikeMultiplier) {
      console.log("[SKIP] volatility spike", {
        SYMBOL: symbol,
        move,
        threshold: vol * ENGINE.spikeMultiplier,
      });
      return;
    }

    const rangeValues = closes.slice(-config.rangeWindow);
    const rangePct =
      (Math.max(...rangeValues) - Math.min(...rangeValues)) /
      Math.min(...rangeValues);

    if (rangePct < config.minRangePct) {
      console.log("[SKIP] tight consolidation", {
        SYMBOL: symbol,
        rangePct,
        required: config.minRangePct,
      });
      return;
    }
  }

  const emaNow = calculateEMA(closes, config.emaPeriod);
  const emaPrev = calculateEMA(closes.slice(0, -1), config.emaPeriod);

  if (!ENGINE.testMode && (!emaNow || !emaPrev)) {
    console.log("[SKIP] ema unavailable", {
      SYMBOL: symbol,
    });
    return;
  }

  const emaSlope = (emaNow ?? 0) - (emaPrev ?? 0);

  let signal = await runStructureCheck({
    symbol,
    timeframe: config.timeframe,
    candles,
  });

  if (ENGINE.testMode && !signal) {
    const dist = price * 0.002;

    signal = {
      symbol,
      direction: "BUY" as OrderSide,
      sl: price - dist,
      tp1: price + dist,
      reason: "TEST_SIGNAL",
    };

    console.log("[TEST_MODE] forced signal", {
      SYMBOL: symbol,
    });
  }

  if (!signal) {
    console.log("[SKIP] no structure signal", {
      SYMBOL: symbol,
    });
    return;
  }

  if (signal.direction !== "BUY") {
    console.log("[SKIP] short setup ignored (spot long only)", {
      SYMBOL: symbol,
      SIGNAL_REASON: signal.reason,
    });
    return;
  }

  if (!ENGINE.testMode && emaNow !== null) {
    if (signal.direction === "BUY" && (price < emaNow || emaSlope <= 0)) {
      console.log("[SKIP] buy trend filter", {
        SYMBOL: symbol,
        SIGNAL_REASON: signal.reason,
      });
      return;
    }
  }

  const entry = executableEntryPrice({
    midPrice: price,
    side: signal.direction,
    spreadBps: spread.bps,
  });
  const sl = Number(signal.sl);

  if (!Number.isFinite(sl)) {
    console.log("[SKIP] invalid stop loss", {
      SYMBOL: symbol,
    });
    return;
  }

  const riskDist = signal.direction === "BUY" ? entry - sl : sl - entry;

  if (!(riskDist > 0)) {
    console.log("[SKIP] invalid risk distance", {
      SYMBOL: symbol,
      side: signal.direction,
      entry: fmt(entry),
      sl: fmt(sl),
    });
    return;
  }

  const tp1 =
    signal.direction === "BUY"
      ? entry + riskDist * config.rrTarget
      : entry - riskDist * config.rrTarget;

  const risk = ENGINE.testMode
    ? { allowed: true as const }
    : await riskGate(signal);

  if (!risk.allowed) {
    console.log("[ENTRY_BLOCKED]", {
      SYMBOL: symbol,
      reason: risk.reason,
    });
    return;
  }

  const equity = await accountEquity();
  const sizing = await calculateShares({ symbol, entry, stop: sl, config, accountEquity: equity });
  const lotSize = sizing.shares;

  if (!(lotSize > 0)) {
    console.log("[SKIP] position size zero", {
      SYMBOL: symbol,
      LIMITED_BY: sizing.limitedBy,
    });
    return;
  }

  await withEntryLock(async () => {
    const { rows } = await pool.query(
      `
      SELECT 1
      FROM paper_trades
      WHERE symbol = $1
      AND is_closed = false
      LIMIT 1
      `,
      [symbol],
    );

    if (rows.length) {
      console.log("[SKIP] open trade already exists for symbol", {
        SYMBOL: symbol,
      });
      return;
    }

    const res = await executeTradeIntent({
      signalId: signal.reason,
      symbol,
      qty: lotSize,
      side: signal.direction,
      rawSl: sl,
      rawTp1: tp1,
      entryPrice: entry,
    });

    if (res.success) {
      const riskBps = bpsOf(Math.abs(entry - sl), entry);

      console.log("[TRADE_OPENED]", {
        TRADE_ID: res.tradeId,
        SYMBOL: symbol,
        SIDE: signal.direction,
        SIGNAL_REASON: signal.reason,
        ENTRY_PRICE: fmt(entry),
        SL: fmt(sl),
        TP1: fmt(tp1),
        SHARES: lotSize,
        SIZE_LIMITED_BY: sizing.limitedBy,
        RISK_BPS: fmt(riskBps, 2),
        RR_TARGET: config.rrTarget,
      });
    } else {
      console.log("[TRADE_FAILED]", {
        SYMBOL: symbol,
        result: res,
      });
    }
  });
}

/* ---------------------------------------
ENGINE
---------------------------------------- */

export async function startPriceLoop() {
  if (running) {
    console.log("[ENGINE] already running");
    return;
  }

  const locked = await acquireEngineLock();

  if (!locked) {
    console.log("[ENGINE] another instance already running");
    return;
  }

  if ((await automationEnabled()) !== true) {
    console.log("[ENGINE] automation disabled or unreadable");
    await releaseEngineLock();
    return;
  }

  const runtime = buildRuntime();

  running = true;
  globalThis.__OMEGA_ENGINE_RUNNING__ = true;

  const loopId = nextLoopId();

  console.log("[ENGINE] started", {
    loopId,
    symbols: [...runtime.keys()],
    testMode: ENGINE.testMode,
    apiFetchEveryNMinutes: ENGINE.apiFetchEveryNMinutes,
  });

  let lastAutomationCheck = Date.now();
  let lastHeartbeat = Date.now();

  try {
    while (running && currentLoopId() === loopId) {
      try {
        const nowMs = Date.now();

        if (nowMs - lastHeartbeat >= ENGINE.heartbeatMs) {
          lastHeartbeat = nowMs;

          console.log("[ENGINE_HEARTBEAT]", {
            loopId,
            running,
            symbols: [...runtime.keys()],
            time: new Date().toISOString(),
          });
        }

        if (nowMs - lastAutomationCheck > ENGINE.automationCheckMs) {
          lastAutomationCheck = nowMs;

          const enabled = await automationEnabled();
          if (enabled === false) {
            console.log("[ENGINE] automation disabled");
            break;
          }
        }

        const anyAlwaysOpen = [...runtime.values()].some((r) => r.config.session === "CRYPTO");
        if (!ENGINE.testMode && !anyAlwaysOpen && isWeekend()) {
          console.log("[PAUSE] weekend market closed");

          await interruptibleSleep(msUntilNextMinute(), loopId);

          continue;
        }

        // Symbols are independent, but each one holds up to two pooled DB
        // connections (exit lock + its queries). Process a few at a time so
        // a 15-symbol universe can't starve the pool.
        const outcomes = await settleWithLimit(
          [...runtime.values()],
          ENGINE.symbolConcurrency,
          (symbolRuntime) => processSymbol(symbolRuntime, loopId),
        );

        for (const outcome of outcomes) {
          if (outcome.status === "rejected") {
            console.error("[SYMBOL_PROCESS_FAILED]", outcome.reason);
          }
        }

        const retry = outcomes.some(
          (o) => o.status === "fulfilled" && o.value === "retry_late_bar",
        );

        await interruptibleSleep(
          retry ? ENGINE.lateBarRetryMs : msUntilNextMinute(),
          loopId,
        );
      } catch (err) {
        console.error("[ENGINE_LOOP_ERROR]", err);
        await sleep(2000);
      }
    }
  } finally {
    running = false;
    globalThis.__OMEGA_ENGINE_RUNNING__ = false;

    await releaseEngineLock();

    console.log("[ENGINE] stopped");
  }
}

/* ---------------------------------------
STOP ENGINE
---------------------------------------- */

export function stopPriceLoop() {
  nextLoopId();
  running = false;
  globalThis.__OMEGA_ENGINE_RUNNING__ = false;

  console.log("[ENGINE] stop requested");
}
