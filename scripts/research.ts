/**
 * Slow-strategy research on daily bars: textbook long-only strategies on
 * the halaal whitelist, with realistic costs, judged against buy & hold and
 * on a held-out period.
 *
 *   npm run research
 *   npm run research -- --from 2016-01-01 --split 0.6
 *
 * Parameters are fixed in lib/research/dailyStrategies.ts and are NOT
 * tuned here. The first part of the history (--split, default 60%) is the
 * in-sample period; only the remainder counts as an out-of-sample check.
 */

import { writeFile } from "node:fs/promises";
import { HALAAL_WHITELIST } from "@/lib/compliance/halaalWhitelist";
import { loadDaily } from "@/lib/research/dailyData";
import {
  breakout55_20,
  buyAndHold,
  goldenCross,
  momentumTop,
  trend200,
  type Strategy,
} from "@/lib/research/dailyStrategies";
import { metrics, simulateDaily, toSeries } from "@/lib/research/dailySimulate";
import { dataPath } from "@/lib/dataDir";

function arg(name: string) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const from = arg("from") ?? "2016-01-01";
const to = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
const split = Number(arg("split") ?? 0.6);
const START = 10_000;
const WARMUP = 260; // bars of history before the first decision

const EQUITIES = HALAAL_WHITELIST.filter((e) => e.region === "US" && e.enabled).map((e) => e.symbol);
const CRYPTO = ["BTC", "ETH", "SOL"];

type Book = {
  name: string;
  symbols: string[];
  feeBps: number;
  spreadBps: number;
  periodsPerYear: number;
  strategies: Strategy[];
};

const BOOKS: Book[] = [
  {
    name: `US equities (${EQUITIES.length} whitelisted) · Trading 212 0.15% FX/side`,
    symbols: EQUITIES,
    feeBps: 15,
    spreadBps: 4,
    periodsPerYear: 252,
    strategies: [buyAndHold, trend200, goldenCross, breakout55_20, momentumTop(5)],
  },
  {
    name: "Crypto (BTC, ETH, SOL) · Binance 0.10%/side",
    symbols: CRYPTO,
    feeBps: 10,
    spreadBps: 2,
    periodsPerYear: 365,
    strategies: [buyAndHold, trend200, goldenCross, breakout55_20, { ...momentumTop(1, 90, 0), label: "momentum top 1 (90d)" }],
  },
];

const f1 = (x: number | undefined) => (x === undefined ? "—" : x.toFixed(1));
const f2 = (x: number | undefined) => (x === undefined ? "—" : x.toFixed(2));

const HEAD = ["", "CAGR%", "maxDD%", "Sharpe", "expo%", "trades", "win%", "avg%"];
function row(label: string, m: ReturnType<typeof metrics>) {
  const cells = m
    ? [f1(m.cagrPct), f1(m.maxDrawdownPct), f2(m.sharpe), f1(m.exposurePct), String(m.trades), f1(m.winRatePct), f2(m.avgTradePct)]
    : ["—", "—", "—", "—", "—", "—", "—"];
  return [label.padEnd(24), ...cells.map((c) => c.padStart(8))].join("");
}
const header = () => [HEAD[0].padEnd(24), ...HEAD.slice(1).map((h) => h.padStart(8))].join("");

async function main() {
  console.log(`Daily research ${from} → ${to} · start ${START} · in-sample ${Math.round(split * 100)}%`);
  const data = await loadDaily(EQUITIES, CRYPTO, from, to);
  const report: Record<string, unknown> = {};

  for (const book of BOOKS) {
    const series = book.symbols.map((s) => toSeries(s, data.get(s) ?? [])).filter((s) => s.bars.length > WARMUP);
    const calendar = [...new Set(series.flatMap((s) => s.bars.map((b) => b.date)))].sort();
    const startIndex = Math.min(WARMUP, calendar.length - 2);
    const evalDates = calendar.slice(startIndex);
    const splitDate = evalDates[Math.floor(evalDates.length * split)];
    const ranges = {
      full: { from: evalDates[0], to: evalDates[evalDates.length - 1] },
      inSample: { from: evalDates[0], to: splitDate },
      outOfSample: { from: splitDate, to: evalDates[evalDates.length - 1] },
    };

    console.log(`\n=== ${book.name}`);
    console.log(
      `    in-sample ${ranges.inSample.from} → ${ranges.inSample.to} · out-of-sample ${ranges.outOfSample.from} → ${ranges.outOfSample.to}`,
    );

    const results = book.strategies.map((strategy) => ({
      strategy,
      result: simulateDaily({
        series,
        calendar,
        startIndex,
        strategy,
        feeBps: book.feeBps,
        spreadBps: book.spreadBps,
        startEquity: START,
      }),
    }));

    const bookReport: Record<string, unknown> = { ranges };
    for (const [label, range] of Object.entries(ranges)) {
      console.log(`\n  ${label}`);
      console.log(`  ${header()}`);
      for (const { strategy, result } of results) {
        const m = metrics(result.curve, result.trades, book.periodsPerYear, range);
        console.log(`  ${row(strategy.label, m)}`);
        ((bookReport[strategy.id] ??= {}) as Record<string, unknown>)[label] = m;
      }
    }

    // Calendar-year returns
    const years = [...new Set(evalDates.map((d) => d.slice(0, 4)))];
    console.log(`\n  calendar-year return %`);
    console.log(`  ${"".padEnd(24)}${years.map((y) => y.padStart(8)).join("")}`);
    for (const { strategy, result } of results) {
      const cells = years.map((y) => {
        const pts = result.curve.filter((p) => p.date.startsWith(y));
        const prev = result.curve.filter((p) => p.date < `${y}-01-01`).at(-1) ?? pts[0];
        return pts.length ? f1((pts[pts.length - 1].equity / prev.equity - 1) * 100) : "—";
      });
      console.log(`  ${strategy.label.padEnd(24)}${cells.map((c) => c.padStart(8)).join("")}`);
      ((bookReport[strategy.id] ??= {}) as Record<string, unknown>).fees = result.fees;
    }
    report[book.name] = bookReport;
  }

  const out = dataPath("research", `report-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  await writeFile(out, JSON.stringify(report, null, 1));
  console.log(`\nReport: ${out}`);
  console.log(
    "\nCaveats: the stock universe is today's whitelist (survivorship bias flatters every long strategy and buy & hold alike);" +
      " dividends are in adjusted prices and not purified; no tax.",
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
