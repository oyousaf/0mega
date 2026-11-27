import { pool } from "@/lib/db";
import type { Candle } from "@/types/trade";

/**
 * Kronos in shadow mode.
 *
 * On completed bars the engine hands its candles to `kronosShadow`, which
 * asks the Python sidecar (kronos/server.py) for a forecast, stores it, and
 * later scores it against what the market actually did. Nothing here is
 * read by signal, risk or execution code: forecasts are only logged and
 * reported, so the frozen forward test is unaffected.
 *
 * Off unless KRONOS_URL is set.
 */

const intEnv = (name: string, fallback: number, min = 1) => {
  const n = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(n) && n >= min ? n : fallback;
};

export function kronosConfig() {
  const horizonBars = intEnv("KRONOS_HORIZON_BARS", 15);
  return {
    url: process.env.KRONOS_URL?.replace(/\/+$/, "") || null,
    token: process.env.KRONOS_TOKEN || null,
    horizonBars,
    // Default: one forecast per horizon, so scored forecasts don't overlap
    // and the hit rate isn't inflated by correlated samples.
    everyNBars: intEnv("KRONOS_EVERY_N_BARS", horizonBars),
    samples: intEnv("KRONOS_SAMPLES", 8),
    lookback: Math.min(512, intEnv("KRONOS_LOOKBACK", 250, 64)),
    timeoutMs: intEnv("KRONOS_TIMEOUT_MS", 180_000, 1_000),
  };
}

export const kronosEnabled = () => Boolean(kronosConfig().url);

type SidecarForecast = {
  model: string;
  lastClose: number;
  predLen: number;
  samples: number;
  targetTs: number;
  meanClose: number;
  q10: number;
  q50: number;
  q90: number;
  probUp: number;
  expectedReturnBps: number;
  predVolAnn: number | null;
  latencyMs: number;
};

type SidecarState = {
  inFlight: Set<string>;
  lastOkAt: number | null;
  lastErrorAt: number | null;
  lastError: string | null;
  lastLatencyMs: number | null;
  consecutiveFailures: number;
  pausedUntil: number;
};

declare global {
  var __OMEGA_KRONOS__: SidecarState | undefined;
  var __OMEGA_KRONOS_QUEUE__: Promise<unknown> | undefined;
}

/**
 * The sidecar runs one inference at a time, and every symbol's forecast
 * falls on the same bar. Send them one after another so each request's
 * timeout covers its own inference, not the queue in front of it.
 */
function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const run = (globalThis.__OMEGA_KRONOS_QUEUE__ ?? Promise.resolve()).then(task, task);
  globalThis.__OMEGA_KRONOS_QUEUE__ = run.catch(() => undefined);
  return run;
}

function state(): SidecarState {
  globalThis.__OMEGA_KRONOS__ ??= {
    inFlight: new Set(),
    lastOkAt: null,
    lastErrorAt: null,
    lastError: null,
    lastLatencyMs: null,
    consecutiveFailures: 0,
    pausedUntil: 0,
  };
  return globalThis.__OMEGA_KRONOS__;
}

export function kronosSidecarStatus() {
  const s = state();
  return {
    enabled: kronosEnabled(),
    lastOkAt: s.lastOkAt ? new Date(s.lastOkAt).toISOString() : null,
    lastErrorAt: s.lastErrorAt ? new Date(s.lastErrorAt).toISOString() : null,
    lastError: s.lastError,
    lastLatencyMs: s.lastLatencyMs,
    backingOff: s.pausedUntil > Date.now(),
  };
}

const intervalMsOf = (timeframe: string) =>
  (Number.parseInt(timeframe, 10) || 1) * 60_000;

async function requestForecast(candles: Candle[], intervalMs: number) {
  const cfg = kronosConfig();
  const res = await fetch(`${cfg.url}/forecast`, {
    method: "POST",
    signal: AbortSignal.timeout(cfg.timeoutMs),
    headers: {
      "Content-Type": "application/json",
      ...(cfg.token ? { Authorization: `Bearer ${cfg.token}` } : {}),
    },
    body: JSON.stringify({
      candles: candles.slice(-cfg.lookback).map((c) => ({
        t: c.timestamp,
        o: c.open,
        h: c.high,
        l: c.low,
        c: c.close,
        v: c.volume ?? 0,
      })),
      intervalSec: intervalMs / 1000,
      predLen: cfg.horizonBars,
      samples: cfg.samples,
    }),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`HTTP ${res.status} ${text.slice(0, 120)}`);
  }
  const data = (await res.json()) as SidecarForecast;
  const numbers = [data.meanClose, data.q10, data.q50, data.q90, data.probUp, data.expectedReturnBps];
  if (!numbers.every(Number.isFinite) || data.probUp < 0 || data.probUp > 1) {
    throw new Error("Malformed forecast");
  }
  return data;
}

/** Fill in outcomes for forecasts whose target bar is now in `candles`. */
async function resolvePending(symbol: string, timeframe: string, candles: Candle[]) {
  const newest = candles[candles.length - 1]?.timestamp;
  if (!newest) return;

  const { rows } = await pool.query<{ id: string; target_ts: Date; base_close: number }>(
    `SELECT id, target_ts, base_close FROM kronos_forecasts
      WHERE status = 'pending' AND symbol = $1 AND timeframe = $2 AND target_ts <= $3
      ORDER BY target_ts LIMIT 200`,
    [symbol, timeframe, new Date(newest)],
  );
  if (!rows.length) return;

  const byTs = new Map(candles.map((c) => [c.timestamp, c]));

  for (const row of rows) {
    const target = row.target_ts.getTime();
    const bar = byTs.get(target);
    if (bar) {
      const actualBps = Math.log(bar.close / row.base_close) * 10_000;
      await pool.query(
        `UPDATE kronos_forecasts
            SET actual_close = $2, actual_return_bps = $3, resolved_at = now(), status = 'resolved'
          WHERE id = $1 AND status = 'pending'`,
        [row.id, bar.close, actualBps],
      );
    } else {
      // Target bar never printed (market closed, feed gap) or scrolled out
      // of the window: don't score against a substitute bar.
      await pool.query(
        `UPDATE kronos_forecasts SET status = 'expired', resolved_at = now()
          WHERE id = $1 AND status = 'pending'`,
        [row.id],
      );
    }
  }
}

async function recordForecast(symbol: string, timeframe: string, candles: Candle[]) {
  const cfg = kronosConfig();
  const s = state();
  const intervalMs = intervalMsOf(timeframe);
  const base = candles[candles.length - 1];

  if (Math.floor(base.timestamp / intervalMs) % cfg.everyNBars !== 0) return;
  if (candles.length < 64) return;
  if (s.pausedUntil > Date.now()) return;

  const key = `${symbol}:${timeframe}`;
  if (s.inFlight.has(key)) return;
  s.inFlight.add(key);

  try {
    const f = await enqueue(() => requestForecast(candles, intervalMs));
    s.lastOkAt = Date.now();
    s.lastLatencyMs = f.latencyMs;
    s.consecutiveFailures = 0;

    await pool.query(
      `INSERT INTO kronos_forecasts (
         symbol, timeframe, model, base_ts, target_ts, horizon_bars, base_close,
         mean_close, q10, q50, q90, prob_up, expected_return_bps, pred_vol_ann,
         samples, latency_ms)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
       ON CONFLICT (symbol, timeframe, base_ts, horizon_bars) DO NOTHING`,
      [
        symbol,
        timeframe,
        f.model,
        new Date(base.timestamp),
        new Date(base.timestamp + cfg.horizonBars * intervalMs),
        cfg.horizonBars,
        base.close,
        f.meanClose,
        f.q10,
        f.q50,
        f.q90,
        f.probUp,
        f.expectedReturnBps,
        f.predVolAnn,
        f.samples,
        f.latencyMs,
      ],
    );
  } catch (err) {
    s.lastErrorAt = Date.now();
    s.lastError = err instanceof Error ? err.message : String(err);
    s.consecutiveFailures++;
    // Back off up to 10 minutes so a dead sidecar isn't hammered every bar.
    s.pausedUntil = Date.now() + Math.min(10, 2 ** (s.consecutiveFailures - 1)) * 60_000;
    console.warn("[KRONOS_SHADOW_FAILED]", { symbol, error: s.lastError });
  } finally {
    s.inFlight.delete(key);
  }
}

/**
 * Fire-and-forget hook for the price loop. Never throws and never awaits
 * inference on the engine's path.
 */
export function kronosShadow(symbol: string, timeframe: string, candles: Candle[]) {
  if (!kronosEnabled() || !candles.length) return;
  const snapshot = candles.slice();

  void (async () => {
    try {
      await resolvePending(symbol, timeframe, snapshot);
    } catch (err) {
      console.warn("[KRONOS_SHADOW_RESOLVE_FAILED]", {
        symbol,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    await recordForecast(symbol, timeframe, snapshot);
  })();
}

/* ---------------------------------------
SCORING
---------------------------------------- */

export type KronosScore = {
  resolved: number;
  hitRate: number | null;
  zScore: number | null;
  brier: number | null;
  maeBps: number | null;
  naiveMaeBps: number | null;
  coverage80: number | null;
};

type ScoreRow = {
  symbol: string | null;
  resolved: string;
  directional: string;
  hits: string;
  brier: number | null;
  mae: number | null;
  naive_mae: number | null;
  covered: string;
};

function toScore(r: ScoreRow | undefined): KronosScore {
  const resolved = Number(r?.resolved ?? 0);
  const directional = Number(r?.directional ?? 0);
  const hits = Number(r?.hits ?? 0);
  return {
    resolved,
    hitRate: directional ? hits / directional : null,
    // One-sided test against a coin flip; |z| < 1.96 means "could be luck".
    zScore: directional ? (hits - directional / 2) / Math.sqrt(directional / 4) : null,
    brier: r?.brier ?? null,
    maeBps: r?.mae ?? null,
    naiveMaeBps: r?.naive_mae ?? null,
    coverage80: resolved ? Number(r?.covered ?? 0) / resolved : null,
  };
}

export async function kronosSummary() {
  const scoreSql = `
    SELECT symbol,
           count(*) AS resolved,
           count(*) FILTER (WHERE actual_return_bps <> 0 AND prob_up <> 0.5) AS directional,
           count(*) FILTER (WHERE (prob_up > 0.5 AND actual_return_bps > 0)
                               OR (prob_up < 0.5 AND actual_return_bps < 0)) AS hits,
           avg(power(prob_up - (actual_return_bps > 0)::int, 2))
             FILTER (WHERE actual_return_bps <> 0) AS brier,
           avg(abs(expected_return_bps - actual_return_bps)) AS mae,
           avg(abs(actual_return_bps)) AS naive_mae,
           count(*) FILTER (WHERE actual_close BETWEEN q10 AND q90) AS covered
      FROM kronos_forecasts
     WHERE status = 'resolved'
     GROUP BY GROUPING SETS ((symbol), ())`;

  const [scores, latest, counts] = await Promise.all([
    pool.query<ScoreRow>(scoreSql),
    pool.query<{
      symbol: string;
      base_ts: Date;
      target_ts: Date;
      prob_up: number;
      expected_return_bps: number;
      pred_vol_ann: number | null;
      base_close: number;
      q10: number;
      q90: number;
      model: string;
    }>(
      `SELECT DISTINCT ON (symbol) symbol, base_ts, target_ts, prob_up, expected_return_bps,
              pred_vol_ann, base_close, q10, q90, model
         FROM kronos_forecasts ORDER BY symbol, base_ts DESC`,
    ),
    pool.query<{ pending: string; expired: string }>(
      `SELECT count(*) FILTER (WHERE status = 'pending') AS pending,
              count(*) FILTER (WHERE status = 'expired') AS expired
         FROM kronos_forecasts`,
    ),
  ]);

  const overall = scores.rows.find((r) => r.symbol === null);
  const cfg = kronosConfig();

  return {
    sidecar: kronosSidecarStatus(),
    config: { horizonBars: cfg.horizonBars, everyNBars: cfg.everyNBars, samples: cfg.samples },
    pending: Number(counts.rows[0]?.pending ?? 0),
    expired: Number(counts.rows[0]?.expired ?? 0),
    overall: toScore(overall),
    bySymbol: scores.rows
      .filter((r) => r.symbol !== null)
      .map((r) => ({ symbol: r.symbol as string, ...toScore(r) })),
    latest: latest.rows.map((r) => ({
      symbol: r.symbol,
      model: r.model,
      baseTs: r.base_ts.toISOString(),
      targetTs: r.target_ts.toISOString(),
      probUp: r.prob_up,
      expectedReturnBps: r.expected_return_bps,
      predVolAnn: r.pred_vol_ann,
      bandBps: [
        Math.log(r.q10 / r.base_close) * 10_000,
        Math.log(r.q90 / r.base_close) * 10_000,
      ] as [number, number],
    })),
  };
}
