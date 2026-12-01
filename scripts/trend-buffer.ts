/**
 * Does a buffer band cut Trend 200's whipsaw, and does Trend 200 beat
 * simply holding a Shariah index fund?
 *
 *   npm run trend-buffer
 *
 * Universe: today's enabled US whitelist, Alpaca adjusted daily bars from
 * 2016. Costs as live: 0.15% FX per side plus 4 bp spread. Benchmarks:
 * SPUS (S&P 500 Shariah) and HLAL (FTSE USA Shariah), held from the same
 * day, plus ISWD (MSCI World Islamic, GBP line) over its cached year.
 * The bands are a fixed menu (1/2/3%), not tuned to this data.
 */

import { HALAAL_WHITELIST } from "@/lib/compliance/halaalWhitelist";
import { cachedHistory } from "@/lib/marketData/eodhd";
import { loadDaily } from "@/lib/research/dailyData";
import { buyAndHold, trend200, trend200Band, type Strategy } from "@/lib/research/dailyStrategies";
import { metrics, simulateDaily, toSeries } from "@/lib/research/dailySimulate";

const FROM = "2016-01-01";
const TO = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
const START = 10_000;
const WARMUP = 260;
const FEE_BPS = 15;
const SPREAD_BPS = 4;
const BENCHMARKS = ["SPUS", "HLAL"];

const EQUITIES = HALAAL_WHITELIST.filter((e) => e.region === "US" && e.enabled && e.assetClass === "equity").map((e) => e.symbol);
const STRATEGIES: Strategy[] = [trend200, trend200Band(1), trend200Band(2), trend200Band(3), { ...buyAndHold, label: "hold all stocks" }];

const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
const f = (x: number | undefined | null, d = 1) => (x === undefined || x === null ? "—" : x.toFixed(d));

async function main() {
  console.log(`Trend 200 buffer test · ${EQUITIES.length} US stocks · ${FROM} → ${TO} · costs ${FEE_BPS} bp/side + ${SPREAD_BPS} bp spread`);
  const data = await loadDaily([...EQUITIES, ...BENCHMARKS], [], FROM, TO);

  const series = EQUITIES.map((s) => toSeries(s, data.get(s) ?? [])).filter((s) => s.bars.length > WARMUP);
  const calendar = [...new Set(series.flatMap((s) => s.bars.map((b) => b.date)))].sort();
  const startIndex = Math.min(WARMUP, calendar.length - 2);

  const runs = [
    ...STRATEGIES.map((strategy) => ({
      label: strategy.label,
      result: simulateDaily({ series, calendar, startIndex, strategy, feeBps: FEE_BPS, spreadBps: SPREAD_BPS, startEquity: START }),
    })),
    ...BENCHMARKS.map((b) => ({
      label: `hold ${b} (fund)`,
      result: simulateDaily({
        series: [toSeries(b, data.get(b) ?? [])],
        calendar,
        startIndex,
        strategy: { ...buyAndHold, slots: () => 1 },
        feeBps: 0,
        spreadBps: 0,
        startEquity: START,
      }),
    })),
  ];

  const spusStart = data.get("SPUS")?.[0]?.date ?? FROM;
  const end = calendar[calendar.length - 1];
  const periods = [
    { name: "Since SPUS launched", from: calendar.find((d) => d > spusStart) ?? spusStart, to: end },
    { name: "Last 3 years", from: calendar.find((d) => d >= daysAgo(3 * 365)) ?? end, to: end },
    { name: "Last 12 months", from: calendar.find((d) => d >= daysAgo(365)) ?? end, to: end },
  ];

  for (const p of periods) {
    console.log(`\n=== ${p.name} (${p.from} → ${p.to})`);
    console.log(["".padEnd(20), "return%", "CAGR%", "maxDD%", "Sharpe", "invested%", "trades", "whipsaws"].map((h, i) => (i ? h.padStart(10) : h)).join(""));
    for (const r of runs) {
      const m = metrics(r.result.curve, r.result.trades, 252, p);
      // A whipsaw: bought and sold again within 10 trading days.
      const inRange = r.result.trades.filter((t) => t.entryDate >= p.from && t.entryDate <= p.to);
      const whipsaws = inRange.filter((t) => t.exitDate && calendar.indexOf(t.exitDate) - calendar.indexOf(t.entryDate) <= 10).length;
      console.log(
        [
          r.label.padEnd(20),
          f(m?.totalReturnPct),
          f(m?.cagrPct),
          f(m?.maxDrawdownPct),
          f(m?.sharpe, 2),
          f(m?.exposurePct, 0),
          String(m ? inRange.length : "—"),
          String(m ? whipsaws : "—"),
        ]
          .map((c, i) => (i ? c.padStart(10) : c))
          .join(""),
      );
    }
  }

  // ISWD, the fund on the dashboard: GBP line, about one year cached.
  const iswd = await cachedHistory("ISWD.LSE");
  const fromBar = iswd.find((b) => b.date >= daysAgo(365));
  const last = iswd[iswd.length - 1];
  if (fromBar && last) {
    let peak = 0;
    let dd = 0;
    for (const b of iswd.filter((x) => x.date >= fromBar.date)) {
      peak = Math.max(peak, b.close);
      dd = Math.max(dd, 1 - b.close / peak);
    }
    console.log(
      `\nISWD (MSCI World Islamic, GBP) ${fromBar.date} → ${last.date}: return ${f((last.close / fromBar.close - 1) * 100)}% · max drawdown ${f(dd * 100)}% (price only, before its dividends)`,
    );
  }

  console.log(
    "\nCaveats: the stock list is today's whitelist, so every stock strategy (and 'hold all stocks') is flattered by survivorship;" +
      " stock returns are in USD with dividends; SPUS/HLAL are real funds after their fees.",
  );
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
