/**
 * Backtest the live entry/exit rules on historical bars.
 *
 *   npm run backtest                      # every configured symbol, last 365 days
 *   npm run backtest -- --days 730
 *   npm run backtest -- --symbols NVDA,BTC
 *   npm run backtest -- --usd-gbp 0.79
 *
 * Runs twice, with and without the cost filter, so its effect is visible.
 * Bars are cached under data/backtest/; the report is written next to them.
 */

import { writeFile } from "node:fs/promises";
import { SYMBOL_CONFIG, type SymbolConfig } from "@/lib/trading/config/symbolConfig";
import { RISK_CONFIG } from "@/lib/trading/config/riskConfig";
import { loadBars } from "@/lib/backtest/data";
import { runBacktest, summarise, type BacktestTrade } from "@/lib/backtest/simulate";
import { dataPath } from "@/lib/dataDir";

function arg(name: string) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const days = Number(arg("days") ?? 365);
const usdToGbp = Number(arg("usd-gbp") ?? 0.79);
const startEquityGbp = RISK_CONFIG.initialEquity;
const wanted = arg("symbols")?.split(",").map((s) => s.trim().toUpperCase());

const configs: SymbolConfig[] = Object.values(SYMBOL_CONFIG).filter(
  (c) => !wanted || wanted.includes(c.symbol),
);

const to = Math.floor(Date.now() / 86_400_000) * 86_400_000; // midnight UTC, stable cache key
const from = to - days * 86_400_000;

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const gbp = (x: number) => `${x < 0 ? "-" : ""}£${Math.abs(x).toFixed(0)}`;
const r = (x: number) => `${x >= 0 ? "+" : ""}${x.toFixed(3)}R`;

function line(label: string, s: ReturnType<typeof summarise>) {
  return [
    label.padEnd(16),
    String(s.trades).padStart(6),
    pct(s.winRate).padStart(7),
    r(s.avgRNet).padStart(9),
    r(s.avgRGross).padStart(9),
    (s.profitFactor === null ? "—" : s.profitFactor.toFixed(2)).padStart(6),
    gbp(s.netGbp).padStart(9),
    gbp(s.feesGbp).padStart(8),
    `${s.maxDrawdownPct.toFixed(1)}%`.padStart(7),
    s.tradesPerDay.toFixed(2).padStart(6),
    s.avgRiskBps.toFixed(0).padStart(6),
    s.avgCostBps.toFixed(0).padStart(5),
  ].join(" ");
}

const HEADER = [
  "".padEnd(16),
  "trades".padStart(6),
  "win".padStart(7),
  "net R".padStart(9),
  "gross R".padStart(9),
  "PF".padStart(6),
  "net".padStart(9),
  "fees".padStart(8),
  "maxDD".padStart(7),
  "/day".padStart(6),
  "stop".padStart(6),
  "cost".padStart(5),
].join(" ");

function groupBy(trades: BacktestTrade[], key: (t: BacktestTrade) => string) {
  const m = new Map<string, BacktestTrade[]>();
  for (const t of trades) m.set(key(t), [...(m.get(key(t)) ?? []), t]);
  return [...m.entries()].sort((a, b) => a[0].localeCompare(b[0]));
}

function top(map: Map<string, number>, n = 8) {
  return [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, n);
}

async function main() {
  console.log(
    `Backtest ${new Date(from).toISOString().slice(0, 10)} → ${new Date(to).toISOString().slice(0, 10)}` +
      ` · ${configs.length} symbols · start £${startEquityGbp} · USD→GBP ${usdToGbp}`,
  );
  const bars = await loadBars(configs, from, to);
  for (const c of configs) {
    const b = bars.get(c.symbol) ?? [];
    if (b.length < 300) console.log(`  warning: ${c.symbol} has only ${b.length} bars`);
  }

  const window = { equity: 500, crypto: 250 };
  const run = (multiple: string) => {
    process.env.OMEGA_MIN_STOP_COST_MULTIPLE = multiple;
    return runBacktest({ configs, bars, startEquityGbp, usdToGbp, window });
  };

  const withFilter = run(process.env.BACKTEST_COST_MULTIPLE ?? "3");
  const without = run("0");

  console.log(`\n${HEADER}`);
  console.log(line("cost filter ON", summarise(withFilter.trades, startEquityGbp, days)));
  console.log(line("cost filter OFF", summarise(without.trades, startEquityGbp, days)));

  for (const [label, result] of [
    ["ON", withFilter],
    ["OFF", without],
  ] as const) {
    console.log(`\n— cost filter ${label}: by market`);
    console.log(HEADER);
    for (const [k, ts] of groupBy(result.trades, (t) => t.market)) console.log(line(k, summarise(ts, startEquityGbp, days)));
  }

  const main = withFilter.trades.length ? withFilter : without;
  const mainLabel = main === withFilter ? "ON" : "OFF";

  console.log(`\n— cost filter ${mainLabel}: by symbol`);
  console.log(HEADER);
  for (const [k, ts] of groupBy(main.trades, (t) => t.symbol)) console.log(line(k, summarise(ts, startEquityGbp, days)));

  console.log(`\n— cost filter ${mainLabel}: by month`);
  console.log(HEADER);
  for (const [k, ts] of groupBy(main.trades, (t) => new Date(t.openedAt).toISOString().slice(0, 7))) {
    console.log(line(k, summarise(ts, startEquityGbp, days)));
  }

  const mid = from + (to - from) / 2;
  console.log(`\n— cost filter ${mainLabel}: first half vs second half`);
  console.log(HEADER);
  console.log(line("first half", summarise(main.trades.filter((t) => t.openedAt < mid), startEquityGbp, days / 2)));
  console.log(line("second half", summarise(main.trades.filter((t) => t.openedAt >= mid), startEquityGbp, days / 2)));

  console.log(`\nMost common reasons for no entry (filter ON):`);
  for (const [k, v] of top(withFilter.skips)) console.log(`  ${String(v).padStart(8)}  ${k}`);
  console.log(`Risk-gate blocks (filter ON):`);
  for (const [k, v] of top(withFilter.blocked)) console.log(`  ${String(v).padStart(8)}  ${k}`);

  const out = dataPath("backtest", `report-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  await writeFile(
    out,
    JSON.stringify(
      {
        from,
        to,
        startEquityGbp,
        usdToGbp,
        symbols: configs.map((c) => c.symbol),
        withFilter: { summary: summarise(withFilter.trades, startEquityGbp, days), trades: withFilter.trades },
        withoutFilter: { summary: summarise(without.trades, startEquityGbp, days), trades: without.trades },
      },
      null,
      1,
    ),
  );
  console.log(`\nReport: ${out}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
