/**
 * Omega against the MSCI World Islamic ETF (ISWD, the GBP line on the LSE).
 *
 * The fair test of the bot: does it beat simply holding a Shariah-screened
 * index fund over the same days? Both series start at 0% on the last close
 * before Omega's first trade, when the account was still all cash.
 *
 * - The account value comes from the broker and is snapshotted every
 *   15 minutes into account_snapshots (one row per London date; the last
 *   write after the US close stands as the day's close).
 * - ISWD closes come from EODHD, one call a night after the UK/EU leg's
 *   refresh, so they fit the free tier's 20 calls a day.
 */

import { pool } from "@/lib/db";
import { cachedHistory, refreshHistory } from "@/lib/marketData/eodhd";
import { convert } from "@/lib/marketData/fx";
import { primaryAdapter } from "@/lib/execution/router";
import { RISK_CONFIG } from "@/lib/trading/config/riskConfig";
import { localDate, previousWeekday } from "@/lib/strategies/trend200";
import { zonedParts } from "@/lib/market/sessions";

export const BENCHMARK = { ticker: "ISWD.LSE", label: "MSCI World Islamic", symbol: "ISWD" } as const;

const SNAPSHOT_MS = 15 * 60_000;
const LONDON = "Europe/London";
/** After the UK/EU leg's 22:30 data refresh has had its share of the budget */
const REFRESH_AT_MIN = 22 * 60 + 45;

declare global {
  var __OMEGA_BENCHMARK__: { timer: NodeJS.Timeout | null; refreshedFor: string | null } | undefined;
}

function state() {
  globalThis.__OMEGA_BENCHMARK__ ??= { timer: null, refreshedFor: null };
  return globalThis.__OMEGA_BENCHMARK__;
}

const isWeekday = (date: string) => ![0, 6].includes(new Date(`${date}T12:00:00Z`).getUTCDay());

/** Write today's broker account value (weekdays; overwrites earlier writes today) */
export async function recordSnapshot(now = Date.now()) {
  const day = localDate(now, LONDON);
  if (!isWeekday(day)) return null;

  const adapter = primaryAdapter();
  if (adapter.capabilities.simulated) return null;

  const a = await adapter.getAccount();
  const toGbp = (v: number) => (a.currency === "GBP" ? v : convert(v, a.currency, "GBP"));
  const total = await toGbp(a.totalValue);
  if (!(total > 0)) return null;

  await pool.query(
    `INSERT INTO account_snapshots (day, total_value, cash, invested, recorded_at)
     VALUES ($1, $2, $3, $4, now())
     ON CONFLICT (day) DO UPDATE
       SET total_value = EXCLUDED.total_value, cash = EXCLUDED.cash,
           invested = EXCLUDED.invested, recorded_at = now()`,
    [day, total, await toGbp(a.cashAvailable), await toGbp(a.investedValue)],
  );
  return { day, total };
}

async function tick() {
  const s = state();
  try {
    await recordSnapshot();
  } catch (err) {
    console.warn("[BENCHMARK_SNAPSHOT_FAILED]", err instanceof Error ? err.message : err);
  }

  // One EODHD call a night for ISWD's close.
  const now = Date.now();
  const day = localDate(now, LONDON);
  const p = zonedParts(now, LONDON);
  if (isWeekday(day) && p.hour * 60 + p.minute >= REFRESH_AT_MIN && s.refreshedFor !== day) {
    const res = await refreshHistory(BENCHMARK.ticker, day);
    if (!res.error) s.refreshedFor = day;
    else console.warn("[BENCHMARK_REFRESH_FAILED]", res.error);
  }
}

export function startBenchmarkRecorder() {
  const s = state();
  if (s.timer) return;
  s.timer = setInterval(() => void tick(), SNAPSHOT_MS);
  setTimeout(() => void tick(), 30_000);
  console.log("[BENCHMARK] recorder started", { every: "15 min", index: BENCHMARK.ticker });
}

export type BenchmarkPoint = { date: string; omegaPct: number | null; indexPct: number | null };

export type BenchmarkPayload = {
  label: string;
  symbol: string;
  /** The last close before the first trade: both series are 0% here */
  baseline: string | null;
  startValue: number;
  omega: { value: number | null; pct: number | null; asOf: string | null };
  index: { close: number | null; pct: number | null; asOf: string | null };
  points: BenchmarkPoint[];
};

/** Both series as % change since the baseline close, joined by date */
export async function benchmarkSeries(liveTotal: number | null): Promise<BenchmarkPayload> {
  const startValue = RISK_CONFIG.initialEquity;
  const first = await pool.query<{ first: Date | null }>(`SELECT MIN(opened_at) AS first FROM paper_trades`);
  const firstTrade = first.rows[0]?.first ?? null;
  const baseline = firstTrade ? previousWeekday(localDate(firstTrade.getTime(), LONDON)) : null;

  const empty: BenchmarkPayload = {
    label: BENCHMARK.label,
    symbol: BENCHMARK.symbol,
    baseline,
    startValue,
    omega: { value: liveTotal, pct: null, asOf: null },
    index: { close: null, pct: null, asOf: null },
    points: [],
  };
  if (!baseline) return empty;

  const [snaps, bars] = await Promise.all([
    pool.query<{ day: string; total_value: string }>(
      `SELECT to_char(day, 'YYYY-MM-DD') AS day, total_value FROM account_snapshots WHERE day > $1 ORDER BY day`,
      [baseline],
    ),
    cachedHistory(BENCHMARK.ticker),
  ]);

  const base = [...bars].reverse().find((b) => b.date <= baseline);
  const byDate = new Map<string, BenchmarkPoint>([[baseline, { date: baseline, omegaPct: 0, indexPct: base ? 0 : null }]]);
  const pct = (v: number, from: number) => (v / from - 1) * 100;

  for (const s of snaps.rows) {
    byDate.set(s.day, { date: s.day, omegaPct: pct(Number(s.total_value), startValue), indexPct: null });
  }

  // The live value beats a snapshot up to 15 minutes old.
  const today = localDate(Date.now(), LONDON);
  if (liveTotal && liveTotal > 0 && isWeekday(today) && today > baseline) {
    byDate.set(today, { ...(byDate.get(today) ?? { date: today, indexPct: null }), omegaPct: pct(liveTotal, startValue) });
  }

  if (base) {
    for (const b of bars) {
      if (b.date <= baseline) continue;
      const p = byDate.get(b.date) ?? { date: b.date, omegaPct: null, indexPct: null };
      byDate.set(b.date, { ...p, indexPct: pct(b.close, base.close) });
    }
  }

  const points = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
  const lastOmega = [...points].reverse().find((p) => p.omegaPct !== null) ?? null;
  const lastIndex = [...points].reverse().find((p) => p.indexPct !== null) ?? null;
  const lastBar = bars[bars.length - 1];

  return {
    ...empty,
    omega: {
      value: liveTotal ?? (lastOmega ? startValue * (1 + (lastOmega.omegaPct ?? 0) / 100) : null),
      pct: lastOmega?.omegaPct ?? null,
      asOf: lastOmega?.date ?? null,
    },
    index: {
      close: base && lastBar ? lastBar.close : null,
      pct: lastIndex?.indexPct ?? null,
      asOf: lastIndex?.date ?? null,
    },
    points,
  };
}
