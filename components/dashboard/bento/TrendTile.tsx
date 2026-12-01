"use client";

import { FiCheckCircle, FiAlertTriangle, FiClock } from "react-icons/fi";
import Tile, { Stat } from "@/components/bento/Tile";
import { usePolling } from "@/hooks/usePolling";
import type { TrendLeg, TrendPayload } from "@/types/api";

const ukTime = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" });
const ukDay = new Intl.DateTimeFormat("en-GB", { weekday: "short", timeZone: "Europe/London" });
const ukDate = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }); // YYYY-MM-DD

const MARKET_TAG: Record<string, string> = { TREND_200: "US", TREND_200_EU: "UK/EU" };

/** "UK/EU 08:10 ✓" / "US 14:40 next" / "US Mon 14:40" */
export function RunStatus({ leg }: { leg: TrendLeg }) {
  const tag = MARKET_TAG[leg.id] ?? leg.label;
  const last = leg.runs[0];
  const today = ukDate.format(new Date());
  const ranToday = last && String(last.run_date).slice(0, 10) === today;

  if (ranToday && last.status === "failed") {
    return (
      <span className="flex items-center gap-1.5 text-warn">
        <FiAlertTriangle aria-hidden />
        {tag} run had errors
      </span>
    );
  }
  if (ranToday && last.status === "done") {
    const bought = last.summary?.entries?.filter((e) => e.ok).length ?? 0;
    const sold = last.summary?.exits?.filter((e) => e.ok).length ?? 0;
    return (
      <span className="flex items-center gap-1.5 text-up">
        <FiCheckCircle aria-hidden />
        {tag} ran {last.finished_at ? ukTime.format(new Date(last.finished_at)) : ""} · {bought} bought · {sold} sold
      </span>
    );
  }
  if (ranToday) {
    return (
      <span className="flex items-center gap-1.5 text-muted">
        <FiClock aria-hidden />
        {tag} running…
      </span>
    );
  }
  const next = leg.nextRunAt ? new Date(leg.nextRunAt) : null;
  const sameDay = next && ukDate.format(next) === today;
  return (
    <span className="flex items-center gap-1.5 text-muted">
      <FiClock aria-hidden />
      {tag} {next ? `${sameDay ? "" : `${ukDay.format(next)} `}${ukTime.format(next)}` : "—"} next
    </span>
  );
}

/** Trend 200 across every market: which halaal lines sit above their 200-day average */
export default function TrendTile({ index, className = "" }: { index: number; className?: string }) {
  const { data, error } = usePolling<TrendPayload>("/api/strategy/trend", 60_000);
  const frame = { index, eyebrow: "Daily strategy · halaal whitelist", title: "Trend 200", className };

  if (!data || !data.legs.length) {
    return (
      <Tile {...frame}>
        <p className="text-sm text-muted">
          {error ? `Unavailable · ${error}` : data ? "No strategy legs are enabled." : "Loading…"}
        </p>
      </Tile>
    );
  }

  const rows = data.legs
    .flatMap((leg) => leg.rows.map((r) => ({ ...r, market: MARKET_TAG[leg.id] ?? leg.label })))
    .sort((a, b) => b.distancePct - a.distancePct);
  const band = data.legs[0].bandPct ?? 0;
  const buySignals = rows.filter((r) => r.close > r.buyLevel).length;
  const zone = (r: (typeof rows)[number]) => (r.close > r.buyLevel ? "buy" : r.close < r.sellLevel ? "sell" : "band");
  const ZONE = {
    buy: { bar: "left-1/2 bg-up/70", text: "text-up", sr: "above the buy line" },
    band: { bar: "bg-warn/70", text: "text-warn", sr: "inside the buffer band" },
    sell: { bar: "right-1/2 bg-down/70", text: "text-down", sr: "below the sell line" },
  } as const;
  const held = rows.filter((r) => r.held).length;
  const missing = data.legs.flatMap((l) => l.missing);
  const asOf = data.legs.map((l) => l.asOf).filter(Boolean).sort().at(-1) ?? "—";
  const slots = data.legs[0].totalSlots;
  const maxAbs = Math.max(10, ...rows.map((r) => Math.abs(r.distancePct)));

  return (
    <Tile {...frame}>
      <p className="mb-4 max-w-3xl text-xs text-muted">
        Buys a line on a close more than {band}% above its 200-day average and sells it on a close more than {band}%
        below. In between (amber) it holds what it has and buys nothing, which stops stocks that hug the line being
        bought and sold every few days. Each market is checked once a day just after it opens; every position is about
        1/{slots} of the account.
      </p>

      <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
        <Stat label="Buy signals" value={`${buySignals}/${rows.length}`} tone="gold" hint={`more than ${band}% above`} />
        <Stat label="Held" value={held} />
        <Stat
          label="Closes as of"
          value={asOf}
          hint={missing.length ? `${missing.length} without enough history` : undefined}
        />
        <Stat
          label="UK/EU closes"
          value={data.eodhd ? `${data.eodhd.calls}/${data.eodhd.budget}` : "—"}
          hint="EODHD calls used today"
        />
      </div>


      <ul
        className="mt-5 grid grid-cols-1 gap-x-6 gap-y-1.5 sm:grid-cols-2 xl:grid-cols-3"
        aria-label="Distance from 200-day average"
      >
        {rows.map((r) => {
          const width = (Math.min(Math.abs(r.distancePct), maxAbs) / maxAbs) * 50;
          return (
            <li key={`${r.market}-${r.symbol}`} className="flex items-center gap-2.5 text-xs">
              <span className="flex w-16 items-center gap-1.5 font-semibold text-fg">
                {r.symbol}
                {r.held && <FiCheckCircle className="text-gold" aria-label="held" />}
              </span>
              <span className="w-11 shrink-0 rounded-full border border-line px-1.5 text-center text-[0.6rem] text-muted">
                {r.market}
              </span>
              <span className="relative h-2 flex-1 rounded-full bg-white/5" aria-hidden>
                <span
                  className="absolute inset-y-0 rounded-full bg-white/8"
                  style={{ left: `${50 - (band / maxAbs) * 50}%`, width: `${(band / maxAbs) * 100}%` }}
                />
                <span className="absolute inset-y-0 left-1/2 w-px bg-fg/30" />
                <span
                  className={`absolute inset-y-0 rounded-full ${zone(r) === "band" ? (r.above ? "left-1/2" : "right-1/2") : ""} ${ZONE[zone(r)].bar}`}
                  style={{ width: `${width}%` }}
                />
              </span>
              <span className={`w-16 text-right font-mono tabular-nums ${ZONE[zone(r)].text}`}>
                {r.distancePct >= 0 ? "+" : ""}
                {r.distancePct.toFixed(1)}%
                <span className="sr-only"> from the average, {ZONE[zone(r)].sr}</span>
              </span>
            </li>
          );
        })}
      </ul>
    </Tile>
  );
}
