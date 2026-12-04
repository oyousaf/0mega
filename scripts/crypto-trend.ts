/**
 * Would a spot BTC/ETH leg on Trend 200 earn its place?
 *
 *   npm run crypto-trend
 *
 * Universe: BTC and ETH, the established coins that scholars who permit
 * crypto accept for spot buying. Binance spot daily klines (USDT, UTC days)
 * from August 2017, traded at the next day's open like the stock tests.
 * Costs: Binance's 0.10% fee per side plus a 4 bp spread. Each coin gets
 * half the leg; a coin below its line sits in cash, not in the other coin.
 * The bands are the same fixed menu as the stock test, not tuned here.
 *
 * Besides fixed periods, it restarts the test every January so one lucky
 * start (2018 sidesteps that crash) can't carry the verdict alone.
 */

import { loadDaily } from "@/lib/research/dailyData";
import { buyAndHold, trend200, trend200Band, type Strategy } from "@/lib/research/dailyStrategies";
import { metrics, simulateDaily, toSeries } from "@/lib/research/dailySimulate";

const FROM = "2017-08-17";
const TO = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
const COINS = ["BTC", "ETH"];
const START = 10_000;
const WARMUP = 210;
const FEE_BPS = 10;
const SPREAD_BPS = 4;
const PER_YEAR = 365;

const STRATEGIES: Strategy[] = [trend200, trend200Band(1), trend200Band(2), trend200Band(3), { ...buyAndHold, label: "hold" }];

const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
const f = (x: number | undefined | null, d = 1) => (x === undefined || x === null ? "—" : x.toFixed(d));
const row = (cells: string[]) => console.log(cells.map((c, i) => (i ? c.padStart(10) : c.padEnd(18))).join(""));

function run(coins: string[], data: Map<string, ReturnType<typeof toSeries>["bars"]>) {
  const series = coins.map((s) => toSeries(s, data.get(s) ?? [])).filter((s) => s.bars.length > WARMUP);
  const calendar = [...new Set(series.flatMap((s) => s.bars.map((b) => b.date)))].sort();
  const startIndex = Math.min(WARMUP, calendar.length - 2);
  const runs = STRATEGIES.map((strategy) => ({
    label: strategy.label,
    result: simulateDaily({ series, calendar, startIndex, strategy, feeBps: FEE_BPS, spreadBps: SPREAD_BPS, startEquity: START }),
  }));
  return { calendar, runs };
}

async function main() {
  console.log(`Crypto Trend 200 · ${COINS.join(" + ")} · ${FROM} → ${TO} · ${FEE_BPS} bp/side + ${SPREAD_BPS} bp spread · USD`);
  const data = await loadDaily([], COINS, FROM, TO);

  for (const coins of [COINS, ...COINS.map((c) => [c])]) {
    const { calendar, runs } = run(coins, data);
    const end = calendar[calendar.length - 1];
    const first = calendar[WARMUP];
    const periods = [
      { name: "Full test", from: first, to: end },
      { name: "Last 5 years", from: calendar.find((d) => d >= daysAgo(5 * 365)) ?? end, to: end },
      { name: "Last 3 years", from: calendar.find((d) => d >= daysAgo(3 * 365)) ?? end, to: end },
      { name: "Last 12 months", from: calendar.find((d) => d >= daysAgo(365)) ?? end, to: end },
    ];

    console.log(`\n######## ${coins.join(" + ")}`);
    for (const p of periods) {
      console.log(`\n=== ${p.name} (${p.from} → ${p.to})`);
      row(["", "return%", "CAGR%", "maxDD%", "Sharpe", "invested%", "trades"]);
      for (const r of runs) {
        const m = metrics(r.result.curve, r.result.trades, PER_YEAR, p);
        const trades = r.result.trades.filter((t) => t.entryDate >= p.from && t.entryDate <= p.to).length;
        row([r.label, f(m?.totalReturnPct), f(m?.cagrPct), f(m?.maxDrawdownPct), f(m?.sharpe, 2), f(m?.exposurePct, 0), String(m ? trades : "—")]);
      }
    }

    // Start every January to now: does the edge survive the start date?
    console.log(`\n=== CAGR% from each January to ${end}`);
    const years = [...new Set(calendar.slice(WARMUP).map((d) => d.slice(0, 4)))].filter((y) => `${y}-01-01` >= first);
    row(["", ...years]);
    for (const r of runs) {
      row([
        r.label,
        ...years.map((y) => f(metrics(r.result.curve, r.result.trades, PER_YEAR, { from: `${y}-01-01`, to: end })?.cagrPct)),
      ]);
    }
  }

  console.log(
    "\nCaveats: BTC and ETH are picked knowing they survived; returns are in USD, so GBP results move with the dollar;" +
      " Binance klines start in August 2017, so the first trend signal comes in March 2018.",
  );
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
