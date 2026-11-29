"use client";

import { FiCheckCircle, FiAlertTriangle, FiClock } from "react-icons/fi";
import Tile, { Stat } from "@/components/bento/Tile";
import { usePolling } from "@/hooks/usePolling";
import type { TrendPayload } from "@/types/api";

const ukDateTime = new Intl.DateTimeFormat("en-GB", {
  weekday: "short",
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "Europe/London",
});

/** Trend 200: which whitelisted US stocks sit above their 200-day average */
export default function TrendTile({ index, className = "" }: { index: number; className?: string }) {
  const { data, error } = usePolling<TrendPayload>("/api/strategy/trend", 60_000);
  const frame = { index, eyebrow: "Daily strategy · US whitelist", title: "Trend 200", className };

  if (!data) {
    return (
      <Tile {...frame}>
        <p className="text-sm text-muted">{error ? `Unavailable · ${error}` : "Loading…"}</p>
      </Tile>
    );
  }

  const above = data.rows.filter((r) => r.above).length;
  const held = data.rows.filter((r) => r.held).length;
  const lastRun = data.runs[0];
  const maxAbs = Math.max(10, ...data.rows.map((r) => Math.abs(r.distancePct)));

  return (
    <Tile
      {...frame}
      actions={
        lastRun?.status === "failed" ? (
          <span className="flex items-center gap-1.5 rounded-full border border-warn/40 bg-warn/10 px-3 py-1 text-xs font-medium text-warn">
            <FiAlertTriangle aria-hidden /> Last run had errors
          </span>
        ) : (
          <span className="flex items-center gap-1.5 rounded-full border border-line bg-white/4 px-3 py-1 text-xs font-medium text-muted">
            <FiClock aria-hidden />
            Next run {data.scheduler.nextRunAt ? ukDateTime.format(new Date(data.scheduler.nextRunAt)) : "—"} UK
          </span>
        )
      }
    >
      <p className="mb-4 max-w-2xl text-xs text-muted">
        Holds each stock while it closes above its 200-day average and sells when it closes below. Checked once
        a day shortly after the New York open, each position about 1/{data.universe} of the account.
      </p>

      <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
        <Stat label="Above 200-day" value={`${above}/${data.rows.length}`} tone="gold" />
        <Stat label="Held" value={held} />
        <Stat label="Closes as of" value={data.asOf || "—"} />
        <Stat
          label="Last run"
          value={lastRun ? String(lastRun.run_date).slice(0, 10) : "None yet"}
          tone={lastRun?.status === "failed" ? "warn" : "default"}
          hint={
            lastRun?.summary
              ? `${lastRun.summary.entries?.filter((e) => e.ok).length ?? 0} bought · ${lastRun.summary.exits?.filter((e) => e.ok).length ?? 0} sold`
              : undefined
          }
        />
      </div>

      <ul className="mt-5 grid grid-cols-1 gap-x-6 gap-y-1.5 sm:grid-cols-2 xl:grid-cols-3" aria-label="Distance from 200-day average">
        {data.rows.map((r) => {
          const width = (Math.min(Math.abs(r.distancePct), maxAbs) / maxAbs) * 50;
          return (
            <li key={r.symbol} className="flex items-center gap-3 text-xs">
              <span className="flex w-16 items-center gap-1.5 font-semibold text-fg">
                {r.symbol}
                {r.held && <FiCheckCircle className="text-gold" aria-label="held" />}
              </span>
              <span className="relative h-2 flex-1 rounded-full bg-white/5" aria-hidden>
                <span className="absolute inset-y-0 left-1/2 w-px bg-fg/30" />
                <span
                  className={`absolute inset-y-0 rounded-full ${r.above ? "left-1/2 bg-up/70" : "right-1/2 bg-down/70"}`}
                  style={{ width: `${width}%` }}
                />
              </span>
              <span className={`w-16 text-right font-mono tabular-nums ${r.above ? "text-up" : "text-down"}`}>
                {r.distancePct >= 0 ? "+" : ""}
                {r.distancePct.toFixed(1)}%
                <span className="sr-only">{r.above ? " above" : " below"} average</span>
              </span>
            </li>
          );
        })}
      </ul>
    </Tile>
  );
}
