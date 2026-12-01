import type { DailyBar } from "./dailyData";

/**
 * Slow, long-only strategies on daily bars, each with fixed textbook
 * parameters (nothing is tuned to this data):
 *
 *   buy & hold        benchmark: hold every asset from its first bar
 *   trend 200         hold while close > 200-day average
 *   golden cross      hold while 50-day average > 200-day average
 *   breakout 55/20    buy a close above the prior 55-day high,
 *                     sell a close below the prior 20-day low
 *   momentum top N    monthly: hold the N assets with the best 12-month
 *                     return excluding the last month, only if that
 *                     return is positive and price > 200-day average
 *
 * Decisions use the close of day t and trade at the open of day t+1.
 */

export type Series = { symbol: string; bars: DailyBar[]; index: Map<string, number> };

export type Strategy = {
  id: string;
  label: string;
  /** Position slots: each new position is sized at equity / slots */
  slots: (universe: number) => number;
  /** Symbols to hold after the close of `date` (current holdings given) */
  decide: (ctx: { date: string; series: Series[]; held: Set<string>; isRebalanceDay: boolean }) => Set<string>;
};

function closesUpTo(s: Series, date: string, n: number): number[] | null {
  const i = s.index.get(date);
  if (i === undefined || i + 1 < n) return null;
  return s.bars.slice(i + 1 - n, i + 1).map((b) => b.close);
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

function sma(s: Series, date: string, n: number) {
  const c = closesUpTo(s, date, n);
  return c ? mean(c) : null;
}

function lastClose(s: Series, date: string) {
  const i = s.index.get(date);
  return i === undefined ? null : s.bars[i].close;
}

export const buyAndHold: Strategy = {
  id: "buyhold",
  label: "buy & hold",
  slots: (n) => n,
  decide: ({ date, series }) => new Set(series.filter((s) => s.index.has(date)).map((s) => s.symbol)),
};

export const trend200: Strategy = {
  id: "trend200",
  label: "trend 200",
  slots: (n) => n,
  decide: ({ date, series }) => {
    const out = new Set<string>();
    for (const s of series) {
      const avg = sma(s, date, 200);
      const c = lastClose(s, date);
      if (avg !== null && c !== null && c > avg) out.add(s.symbol);
    }
    return out;
  },
};

export const goldenCross: Strategy = {
  id: "cross50_200",
  label: "golden cross",
  slots: (n) => n,
  decide: ({ date, series }) => {
    const out = new Set<string>();
    for (const s of series) {
      const fast = sma(s, date, 50);
      const slow = sma(s, date, 200);
      if (fast !== null && slow !== null && fast > slow) out.add(s.symbol);
    }
    return out;
  },
};

export const breakout55_20: Strategy = {
  id: "breakout55_20",
  label: "breakout 55/20",
  slots: (n) => n,
  decide: ({ date, series, held }) => {
    const out = new Set<string>();
    for (const s of series) {
      const window = closesUpTo(s, date, 56);
      if (!window) continue;
      const c = window[window.length - 1];
      const prior = window.slice(0, -1);
      if (held.has(s.symbol)) {
        const exitLow = Math.min(...prior.slice(-20));
        if (c >= exitLow) out.add(s.symbol);
      } else if (c > Math.max(...prior)) {
        out.add(s.symbol);
      }
    }
    return out;
  },
};

export function momentumTop(n: number, lookback = 252, skip = 21): Strategy {
  return {
    id: `momentum_top${n}`,
    label: `momentum top ${n}`,
    slots: () => n,
    decide: ({ date, series, held, isRebalanceDay }) => {
      if (!isRebalanceDay) return held;
      const ranked = series
        .map((s) => {
          const c = closesUpTo(s, date, lookback + 1);
          const avg = sma(s, date, 200);
          if (!c || avg === null) return null;
          const mom = c[c.length - 1 - skip] / c[0] - 1;
          const last = c[c.length - 1];
          return mom > 0 && last > avg ? { symbol: s.symbol, mom } : null;
        })
        .filter((x): x is { symbol: string; mom: number } => x !== null)
        .sort((a, b) => b.mom - a.mom)
        .slice(0, n);
      return new Set(ranked.map((r) => r.symbol));
    },
  };
}

/**
 * Trend 200 with a buffer band against whipsaw: buy only on a close more
 * than `bandPct` above the 200-day average, and once held, sell only on a
 * close more than `bandPct` below it.
 */
export function trend200Band(bandPct: number): Strategy {
  const b = bandPct / 100;
  return {
    id: `trend200_band${bandPct}`,
    label: `trend 200 ±${bandPct}%`,
    slots: (n) => n,
    decide: ({ date, series, held }) => {
      const out = new Set<string>();
      for (const s of series) {
        const avg = sma(s, date, 200);
        const c = lastClose(s, date);
        if (avg === null || c === null) continue;
        if (held.has(s.symbol) ? c >= avg * (1 - b) : c > avg * (1 + b)) out.add(s.symbol);
      }
      return out;
    },
  };
}
