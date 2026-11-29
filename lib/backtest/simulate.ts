import type { Candle } from "@/types/trade";
import type { SymbolConfig } from "@/lib/trading/config/symbolConfig";
import { RISK_CONFIG } from "@/lib/trading/config/riskConfig";
import { estimateSpread } from "@/lib/market/executionCosts";
import { feeOnFill } from "@/lib/market/tradingCosts";
import { entryWindowOpen, evaluateEntry } from "@/lib/strategies/entryDecision";
import { checkExit } from "@/lib/strategies/exitRules";

/**
 * Portfolio backtest that replays bars through the live engine's own
 * entry decision (evaluateEntry) and exit rule (checkExit), with the
 * engine's sizing caps and daily risk gate.
 *
 * Differences from live, all on the cautious side or noted in the report:
 * - A stop that the bar gaps through fills at the bar's open, not the stop.
 * - One shared cash pool in GBP; a fixed USD→GBP rate for the whole run.
 * - No news-event blackouts (no historical calendar).
 */

export type BacktestOptions = {
  configs: SymbolConfig[];
  bars: Map<string, Candle[]>;
  startEquityGbp: number;
  usdToGbp: number;
  /** Bars of history handed to the entry decision, like the live feed */
  window: { equity: number; crypto: number };
};

export type BacktestTrade = {
  symbol: string;
  market: SymbolConfig["market"];
  openedAt: number;
  closedAt: number;
  entry: number;
  exit: number;
  sl: number;
  tp1: number;
  qty: number;
  reason: "SL_HIT" | "TP_HIT" | "END_OF_DATA";
  grossGbp: number;
  feesGbp: number;
  netGbp: number;
  riskGbp: number;
  rNet: number;
  rGross: number;
  riskBps: number;
  costBps: number;
  limitedBy: string;
};

type Open = Omit<BacktestTrade, "closedAt" | "exit" | "reason" | "grossGbp" | "feesGbp" | "netGbp" | "rNet" | "rGross">;

const dayKey = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export function runBacktest(opts: BacktestOptions) {
  const { configs, bars, usdToGbp } = opts;
  const byConfig = new Map(configs.map((c) => [c.symbol, c]));

  // Merge every symbol's bars into one time-ordered event stream.
  const events: { ts: number; symbol: string; index: number }[] = [];
  for (const c of configs) {
    (bars.get(c.symbol) ?? []).forEach((b, index) => events.push({ ts: b.timestamp, symbol: c.symbol, index }));
  }
  events.sort((a, b) => a.ts - b.ts || a.symbol.localeCompare(b.symbol));

  let realisedGbp = 0;
  const open = new Map<string, Open>();
  const trades: BacktestTrade[] = [];
  const skips = new Map<string, number>();
  const blocked = new Map<string, number>();

  // Daily risk-gate state (UTC day, like riskGate.ts)
  let day = "";
  let openedToday: Record<string, number> = {};
  let pnlToday = 0;
  let symbolToday = new Map<string, { lastClose: number; results: number[] }>();

  const equityGbp = () => opts.startEquityGbp + realisedGbp;
  const openNotionalGbp = () =>
    [...open.values()].reduce((sum, p) => sum + p.entry * p.qty * usdToGbp, 0);

  function close(p: Open, closedAt: number, exit: number, reason: BacktestTrade["reason"]) {
    const config = byConfig.get(p.symbol)!;
    const grossUsd = (exit - p.entry) * p.qty;
    const feesUsd = feeOnFill(config, p.entry * p.qty) + feeOnFill(config, exit * p.qty);
    const grossGbp = grossUsd * usdToGbp;
    const feesGbp = feesUsd * usdToGbp;
    const netGbp = grossGbp - feesGbp;
    realisedGbp += netGbp;
    pnlToday += netGbp;
    const s = symbolToday.get(p.symbol) ?? { lastClose: 0, results: [] };
    s.lastClose = closedAt;
    s.results.push(netGbp);
    symbolToday.set(p.symbol, s);
    open.delete(p.symbol);
    trades.push({
      ...p,
      closedAt,
      exit,
      reason,
      grossGbp,
      feesGbp,
      netGbp,
      rNet: netGbp / p.riskGbp,
      rGross: grossGbp / p.riskGbp,
    });
  }

  for (const ev of events) {
    const config = byConfig.get(ev.symbol)!;
    const series = bars.get(ev.symbol)!;
    const bar = series[ev.index];
    const intervalMs = Number.parseInt(config.timeframe, 10) * 60_000;
    const decidedAt = bar.timestamp + intervalMs; // the bar has just closed

    const today = dayKey(decidedAt);
    if (today !== day) {
      day = today;
      openedToday = {};
      pnlToday = 0;
      symbolToday = new Map();
    }

    const windowLen = config.market === "crypto" ? opts.window.crypto : opts.window.equity;
    const window = series.slice(Math.max(0, ev.index - windowLen + 1), ev.index + 1);

    /* Exits first, on the bar after entry onwards (as the exit watcher) */
    const position = open.get(ev.symbol);
    if (position) {
      if (bar.timestamp <= position.openedAt) continue;
      const spread = estimateSpread(bar, window, config);
      const half = (bar.close * spread.bps) / 20_000;
      const hit = checkExit({ side: "BUY", sl: position.sl, tp1: position.tp1 }, bar.high, bar.low, half);
      if (hit === "SL_HIT") {
        // Gapped through the stop: realistic fill is the open, not the stop.
        const gapFill = bar.open - half;
        close(position, decidedAt, Math.min(position.sl, gapFill), "SL_HIT");
      } else if (hit === "TP_HIT") {
        close(position, decidedAt, position.tp1, "TP_HIT");
      }
      continue; // the engine never enters on the bar it exits or holds
    }

    if (!entryWindowOpen(config, decidedAt)) continue;

    const decision = evaluateEntry(config, window);
    if (!decision.ok) {
      skips.set(decision.skip, (skips.get(decision.skip) ?? 0) + 1);
      continue;
    }

    /* Risk gate, as riskGate.ts */
    const sym = symbolToday.get(ev.symbol);
    const gate = (() => {
      if (sym && decidedAt - sym.lastClose < RISK_CONFIG.cooldownMinutes * 60_000) return "COOLDOWN";
      const cap = RISK_CONFIG.maxTradesPerDayByMarket[config.market];
      if ((openedToday[config.market] ?? 0) >= cap) return "MAX_TRADES_PER_DAY";
      const last = sym?.results.slice(-RISK_CONFIG.maxConsecutiveLosses) ?? [];
      if (last.length === RISK_CONFIG.maxConsecutiveLosses && last.every((x) => x < 0)) {
        return "MAX_CONSECUTIVE_LOSSES";
      }
      if (pnlToday <= -RISK_CONFIG.initialEquity * RISK_CONFIG.maxDailyLossPct) return "MAX_DAILY_LOSS";
      return null;
    })();
    if (gate) {
      blocked.set(gate, (blocked.get(gate) ?? 0) + 1);
      continue;
    }

    /* Sizing, as calculateShares in the price loop */
    const equityUsd = equityGbp() / usdToGbp;
    const cashUsd = Math.max(0, equityGbp() - openNotionalGbp()) / usdToGbp;
    const stopDist = decision.entry - decision.sl;
    const caps = {
      risk: (equityUsd * RISK_CONFIG.riskPerTrade) / stopDist,
      cash: (cashUsd * 0.98) / decision.entry,
      position: (equityUsd * config.maxPositionPct) / decision.entry,
    };
    const [limitedBy, raw] = Object.entries(caps).sort((a, b) => a[1] - b[1])[0];
    const scale = 10 ** config.qtyDecimals;
    const qty = Math.floor(raw * scale) / scale;
    if (!(qty > 0)) {
      blocked.set(`SIZE_ZERO_${limitedBy}`, (blocked.get(`SIZE_ZERO_${limitedBy}`) ?? 0) + 1);
      continue;
    }

    openedToday[config.market] = (openedToday[config.market] ?? 0) + 1;
    open.set(ev.symbol, {
      symbol: ev.symbol,
      market: config.market,
      openedAt: bar.timestamp,
      entry: decision.entry,
      sl: decision.sl,
      tp1: decision.tp1,
      qty,
      riskGbp: stopDist * qty * usdToGbp,
      riskBps: decision.riskBps,
      costBps: decision.costBps,
      limitedBy,
    });
  }

  // Mark anything still open at the last close.
  for (const p of [...open.values()]) {
    const series = bars.get(p.symbol)!;
    const last = series[series.length - 1];
    close(p, last.timestamp, last.close, "END_OF_DATA");
  }

  return { trades, skips, blocked, endEquityGbp: equityGbp() };
}

/* ---------- Summary statistics ---------- */

export function summarise(trades: BacktestTrade[], startEquityGbp: number, periodDays?: number) {
  const n = trades.length;
  const wins = trades.filter((t) => t.netGbp > 0);
  const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
  const grossWin = sum(wins.map((t) => t.netGbp));
  const grossLoss = -sum(trades.filter((t) => t.netGbp < 0).map((t) => t.netGbp));

  let equity = startEquityGbp;
  let peak = equity;
  let maxDd = 0;
  for (const t of [...trades].sort((a, b) => a.closedAt - b.closedAt)) {
    equity += t.netGbp;
    peak = Math.max(peak, equity);
    maxDd = Math.max(maxDd, (peak - equity) / peak);
  }

  const days = periodDays ?? (n ? (Math.max(...trades.map((t) => t.closedAt)) - Math.min(...trades.map((t) => t.openedAt))) / 86_400_000 : 0);

  return {
    trades: n,
    winRate: n ? wins.length / n : 0,
    netGbp: sum(trades.map((t) => t.netGbp)),
    grossGbp: sum(trades.map((t) => t.grossGbp)),
    feesGbp: sum(trades.map((t) => t.feesGbp)),
    returnPct: (sum(trades.map((t) => t.netGbp)) / startEquityGbp) * 100,
    profitFactor: grossLoss > 0 ? grossWin / grossLoss : null,
    avgRNet: n ? sum(trades.map((t) => t.rNet)) / n : 0,
    avgRGross: n ? sum(trades.map((t) => t.rGross)) / n : 0,
    maxDrawdownPct: maxDd * 100,
    tradesPerDay: days > 0 ? n / days : 0,
    avgRiskBps: n ? sum(trades.map((t) => t.riskBps)) / n : 0,
    avgCostBps: n ? sum(trades.map((t) => t.costBps)) / n : 0,
  };
}
