import type { DailyBar } from "./dailyData";
import type { Series, Strategy } from "./dailyStrategies";

/**
 * Long-only, unlevered daily portfolio simulation.
 * - Decide at the close of day t, trade at the open of day t+1.
 * - Each new position gets equity / slots (or the remaining cash).
 * - Costs per side: broker fee plus half the spread, on notional.
 * - Positions are held as units; no rebalancing beyond entries and exits.
 */

export type DailyTrade = {
  symbol: string;
  entryDate: string;
  exitDate: string | null;
  entry: number;
  exit: number;
  returnPct: number;
};

export type DailyResult = {
  strategy: string;
  curve: { date: string; equity: number; invested: number }[];
  trades: DailyTrade[];
  fees: number;
};

export function toSeries(symbol: string, bars: DailyBar[]): Series {
  return { symbol, bars, index: new Map(bars.map((b, i) => [b.date, i])) };
}

export function simulateDaily(opts: {
  series: Series[];
  calendar: string[];
  startIndex: number;
  strategy: Strategy;
  feeBps: number;
  spreadBps: number;
  startEquity: number;
}): DailyResult {
  const { series, calendar, strategy } = opts;
  const bySymbol = new Map(series.map((s) => [s.symbol, s]));
  const slots = strategy.slots(series.length);
  const costIn = 1 + (opts.feeBps + opts.spreadBps / 2) / 10_000;
  const costOut = 1 - (opts.feeBps + opts.spreadBps / 2) / 10_000;

  let cash = opts.startEquity;
  let fees = 0;
  const units = new Map<string, number>();
  const openTrade = new Map<string, { date: string; price: number }>();
  const trades: DailyTrade[] = [];
  const curve: DailyResult["curve"] = [];
  let pendingSells = new Set<string>();
  let pendingBuys = new Set<string>();
  let lastEquity = opts.startEquity;

  const lastClose = (s: Series, date: string) => {
    const i = s.index.get(date);
    if (i !== undefined) return s.bars[i].close;
    // most recent close before `date`
    let lo = 0;
    let hi = s.bars.length - 1;
    let found: number | null = null;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (s.bars[mid].date < date) {
        found = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return found === null ? null : s.bars[found].close;
  };

  for (let k = opts.startIndex; k < calendar.length; k++) {
    const date = calendar[k];

    /* Open: execute yesterday's decisions (sells first to free cash) */
    for (const symbol of [...pendingSells]) {
      const s = bySymbol.get(symbol)!;
      const i = s.index.get(date);
      if (i === undefined) continue; // no bar today; try tomorrow
      const u = units.get(symbol) ?? 0;
      const price = s.bars[i].open;
      const proceeds = u * price * costOut;
      fees += u * price - proceeds;
      cash += proceeds;
      const t = openTrade.get(symbol)!;
      trades.push({
        symbol,
        entryDate: t.date,
        exitDate: date,
        entry: t.price,
        exit: price * costOut,
        returnPct: ((price * costOut) / t.price - 1) * 100,
      });
      units.delete(symbol);
      openTrade.delete(symbol);
      pendingSells.delete(symbol);
    }
    for (const symbol of [...pendingBuys]) {
      const s = bySymbol.get(symbol)!;
      const i = s.index.get(date);
      if (i === undefined) continue;
      const alloc = Math.min(lastEquity / slots, cash);
      pendingBuys.delete(symbol);
      if (!(alloc > 1)) continue;
      const price = s.bars[i].open;
      const u = alloc / (price * costIn);
      fees += alloc - u * price;
      cash -= alloc;
      units.set(symbol, u);
      openTrade.set(symbol, { date, price: price * costIn });
    }

    /* Close: mark to market */
    let invested = 0;
    for (const [symbol, u] of units) {
      const c = lastClose(bySymbol.get(symbol)!, date) ?? 0;
      invested += u * c;
    }
    lastEquity = cash + invested;
    curve.push({ date, equity: lastEquity, invested });

    /* Decide for tomorrow's open */
    const next = calendar[k + 1];
    if (!next) break;
    const held = new Set(units.keys());
    const isRebalanceDay = next.slice(0, 7) !== date.slice(0, 7);
    const desired = strategy.decide({ date, series, held, isRebalanceDay });
    // Keep anything we can't evaluate today (no bar on this date).
    for (const h of held) if (!bySymbol.get(h)!.index.has(date) && !isRebalanceDay) desired.add(h);

    pendingSells = new Set([...held].filter((h) => !desired.has(h)));
    pendingBuys = new Set([...desired].filter((d) => !held.has(d)));
  }

  // Positions still open: mark at the last close, no exit cost.
  const end = calendar[calendar.length - 1];
  for (const [symbol, t] of openTrade) {
    const c = lastClose(bySymbol.get(symbol)!, end) ?? t.price;
    trades.push({ symbol, entryDate: t.date, exitDate: null, entry: t.price, exit: c, returnPct: (c / t.price - 1) * 100 });
  }

  return { strategy: strategy.id, curve, trades, fees };
}

export function metrics(
  curve: DailyResult["curve"],
  trades: DailyTrade[],
  periodsPerYear: number,
  range?: { from: string; to: string },
) {
  const pts = range ? curve.filter((p) => p.date >= range.from && p.date <= range.to) : curve;
  if (pts.length < 2) return null;
  const start = pts[0].equity;
  const end = pts[pts.length - 1].equity;
  const years = (Date.parse(pts[pts.length - 1].date) - Date.parse(pts[0].date)) / (365.25 * 86_400_000);

  const rets: number[] = [];
  let peak = pts[0].equity;
  let maxDd = 0;
  let exposure = 0;
  for (let i = 1; i < pts.length; i++) {
    rets.push(pts[i].equity / pts[i - 1].equity - 1);
    peak = Math.max(peak, pts[i].equity);
    maxDd = Math.max(maxDd, 1 - pts[i].equity / peak);
    exposure += pts[i].equity > 0 ? pts[i].invested / pts[i].equity : 0;
  }
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const sd = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / (rets.length - 1));

  const inRange = trades.filter((t) => !range || (t.entryDate >= range.from && t.entryDate <= range.to));
  const closed = inRange.filter((t) => t.exitDate !== null);

  return {
    totalReturnPct: (end / start - 1) * 100,
    cagrPct: years > 0 ? ((end / start) ** (1 / years) - 1) * 100 : 0,
    maxDrawdownPct: maxDd * 100,
    sharpe: sd > 0 ? (mean / sd) * Math.sqrt(periodsPerYear) : 0,
    exposurePct: (exposure / (pts.length - 1)) * 100,
    trades: inRange.length,
    winRatePct: closed.length ? (closed.filter((t) => t.returnPct > 0).length / closed.length) * 100 : 0,
    avgTradePct: closed.length ? closed.reduce((a, t) => a + t.returnPct, 0) / closed.length : 0,
    years,
  };
}
