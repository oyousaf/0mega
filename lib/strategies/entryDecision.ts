import type { Candle } from "@/types/trade";
import { bpsOf, type SymbolConfig } from "@/lib/trading/config/symbolConfig";
import { SESSION_DEFS, getSessionStatus, zonedParts } from "@/lib/market/sessions";
import { estimateSpread, executableEntryPrice } from "@/lib/market/executionCosts";
import { minStopCostMultiple, roundTripCostBps } from "@/lib/market/tradingCosts";
import { runStructureCheck } from "./marketStructure";

/**
 * The engine's entry decision as a pure function of the bars it has seen.
 * The live price loop and the backtest both call this, so a backtest tests
 * exactly the rules that trade. Database checks (open position, event
 * blackouts, the daily risk gate) stay with the caller.
 */

export const SPIKE_MULTIPLIER = 3;

export function avgAbsReturnPct(values: number[]) {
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

export function calculateEMA(values: number[], period: number) {
  if (values.length < period) return null;
  const k = 2 / (period + 1);
  let ema = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < values.length; i++) ema = values[i] * k + ema * (1 - k);
  return ema;
}

export function rangeBps(values: number[]) {
  return bpsOf(Math.max(...values) - Math.min(...values), values[values.length - 1]);
}

export function minRequiredCandles(config: SymbolConfig) {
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

/** Inside the session and clear of the opening and closing minutes */
export function entryWindowOpen(config: SymbolConfig, now = Date.now()) {
  if (!getSessionStatus(config.session, now).open) return false;
  const def = SESSION_DEFS[config.session];
  const p = zonedParts(now, def.timeZone);
  const minutes = p.hour * 60 + p.minute;
  const open = def.open[0] * 60 + def.open[1];
  const close = def.close[0] * 60 + def.close[1];
  return minutes - open >= config.skipOpenMinutes && close - minutes >= config.skipCloseMinutes;
}

export type EntryDecision =
  | {
      ok: true;
      reason: string;
      entry: number;
      sl: number;
      tp1: number;
      riskBps: number;
      costBps: number;
      spreadBps: number;
    }
  | { ok: false; skip: string; detail?: Record<string, unknown> };

const skip = (reason: string, detail?: Record<string, unknown>): EntryDecision => ({
  ok: false,
  skip: reason,
  detail,
});

/**
 * Decide whether to open a long on the latest completed bar.
 * `testMode` bypasses the market filters and forces a signal, for
 * end-to-end checks of the order path.
 */
export function evaluateEntry(
  config: SymbolConfig,
  candles: Candle[],
  opts: { testMode?: boolean } = {},
): EntryDecision {
  const testMode = Boolean(opts.testMode);
  const latest = candles[candles.length - 1];
  const price = Number(latest?.close);
  if (!Number.isFinite(price) || !(price > 0)) return skip("invalid candle price");

  const spread = estimateSpread(latest, candles, config);
  if (!testMode && spread.bps > config.maxSpreadBps) {
    return skip("spread too wide", { spreadBps: spread.bps, maxSpreadBps: config.maxSpreadBps });
  }

  const closes = candles.map((c) => Number(c.close)).filter((v) => Number.isFinite(v));
  if (closes.length < minRequiredCandles(config)) return skip("insufficient valid closes");

  if (!testMode) {
    const activation = rangeBps(closes.slice(-config.activationWindow));
    if (activation < config.minActivationRangeBps) {
      return skip("activation range not active", {
        activationRangeBps: activation,
        requiredBps: config.minActivationRangeBps,
      });
    }

    if (rangeBps(closes.slice(-config.newsLookback)) >= config.newsSpikeBps) return skip("news spike");

    const regimeVol = avgAbsReturnPct(closes.slice(-config.regimeWindow));
    if (regimeVol < config.regimeMinPct) {
      return skip("low volatility regime", { regimeVol, required: config.regimeMinPct });
    }

    const vol = avgAbsReturnPct(closes.slice(-config.volWindow));
    if (vol < config.minVolPct) return skip("short volatility too low", { vol, required: config.minVolPct });

    const prev = closes[closes.length - 2];
    const move = Math.abs(price - prev) / prev;
    if (move > vol * SPIKE_MULTIPLIER) {
      return skip("volatility spike", { move, threshold: vol * SPIKE_MULTIPLIER });
    }

    const rangeValues = closes.slice(-config.rangeWindow);
    const rangePct = (Math.max(...rangeValues) - Math.min(...rangeValues)) / Math.min(...rangeValues);
    if (rangePct < config.minRangePct) return skip("tight consolidation", { rangePct, required: config.minRangePct });
  }

  const emaNow = calculateEMA(closes, config.emaPeriod);
  const emaPrev = calculateEMA(closes.slice(0, -1), config.emaPeriod);
  if (!testMode && (emaNow === null || emaPrev === null)) return skip("ema unavailable");

  let signal = runStructureCheck({ symbol: config.symbol, timeframe: config.timeframe, candles });
  if (testMode && !signal) {
    const dist = price * 0.002;
    signal = { symbol: config.symbol, direction: "BUY", sl: price - dist, tp1: price + dist, reason: "TEST_SIGNAL" };
  }
  if (!signal) return skip("no structure signal");
  if (signal.direction !== "BUY") return skip("short setup ignored (spot long only)", { reason: signal.reason });

  if (!testMode && emaNow !== null && emaPrev !== null && (price < emaNow || emaNow - emaPrev <= 0)) {
    return skip("buy trend filter", { reason: signal.reason });
  }

  const entry = executableEntryPrice({ midPrice: price, side: "BUY", spreadBps: spread.bps });
  const sl = Number(signal.sl);
  if (!Number.isFinite(sl)) return skip("invalid stop loss");
  const riskDist = entry - sl;
  if (!(riskDist > 0)) return skip("invalid risk distance", { entry, sl });

  const riskBps = bpsOf(riskDist, entry);
  const costBps = roundTripCostBps(config, spread.bps);
  const minRisk = costBps * minStopCostMultiple();
  if (!testMode && riskBps < minRisk) {
    return skip("stop too tight for costs", { riskBps, costBps, minRiskBps: minRisk });
  }

  return {
    ok: true,
    reason: signal.reason,
    entry,
    sl,
    tp1: entry + riskDist * config.rrTarget,
    riskBps,
    costBps,
    spreadBps: spread.bps,
  };
}
