"use client";

import { useState } from "react";
import { FiCheckCircle, FiAlertTriangle, FiClock } from "react-icons/fi";
import Tile, { Stat, SegmentedToggle } from "@/components/bento/Tile";
import { usePolling } from "@/hooks/usePolling";
import type { TrendLeg, TrendPayload } from "@/types/api";

const ukDateTime = new Intl.DateTimeFormat("en-GB", {
  weekday: "short",
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "Europe/London",
});

function LegView({ leg }: { leg: TrendLeg }) {
  const above = leg.rows.filter((r) => r.above).length;
  const held = leg.rows.filter((r) => r.held).length;
  const lastRun = leg.runs[0];
  const maxAbs = Math.max(10, ...leg.rows.map((r) => Math.abs(r.distancePct)));

  return (
    <>
      <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
        <Stat label="Above 200-day" value={`${above}/${leg.rows.length}`} tone="gold" />
        <Stat label="Held" value={held} />
        <Stat
          label="Closes as of"
          value={leg.asOf || "—"}
          hint={leg.missing.length ? `${leg.missing.length} without enough history` : undefined}
        />
        <Stat
          label="Last run"
          value={lastRun ? String(lastRun.run_date).slice(0, 10) : "None yet"}
          tone={lastRun?.status === "failed" ? "warn" : "default"}
          hint={
            lastRun?.summary
              ? `${lastRun.summary.entries?.filter((e) => e.ok).length ?? 0} bought · ${lastRun.summary.exits?.filter((e) => e.ok).length ?? 0} sold`
              : leg.nextRunAt
                ? `next ${ukDateTime.format(new Date(leg.nextRunAt))} UK`
                : undefined
          }
        />
      </div>

      {leg.rows.length === 0 ? (
        <p className="mt-5 text-sm text-muted">No price history yet for this leg.</p>
      ) : (
        <ul
          className="mt-5 grid grid-cols-1 gap-x-6 gap-y-1.5 sm:grid-cols-2 xl:grid-cols-3"
          aria-label={`${leg.label}: distance from 200-day average`}
        >
          {leg.rows.map((r) => {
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
      )}
    </>
  );
}

/** Trend 200: which whitelisted lines sit above their 200-day average, per market */
export default function TrendTile({ index, className = "" }: { index: number; className?: string }) {
  const { data, error } = usePolling<TrendPayload>("/api/strategy/trend", 60_000);
  const [legId, setLegId] = useState<string>("TREND_200");
  const frame = { index, eyebrow: "Daily strategy · halaal whitelist", title: "Trend 200", className };

  if (!data) {
    return (
      <Tile {...frame}>
        <p className="text-sm text-muted">{error ? `Unavailable · ${error}` : "Loading…"}</p>
      </Tile>
    );
  }

  const leg = data.legs.find((l) => l.id === legId) ?? data.legs[0];
  if (!leg) {
    return (
      <Tile {...frame}>
        <p className="text-sm text-muted">No strategy legs are enabled.</p>
      </Tile>
    );
  }
  const failed = leg.runs[0]?.status === "failed";

  return (
    <Tile
      {...frame}
      actions={
        <div className="flex flex-wrap items-center justify-end gap-2">
          {failed ? (
            <span className="flex items-center gap-1.5 rounded-full border border-warn/40 bg-warn/10 px-3 py-1 text-xs font-medium text-warn">
              <FiAlertTriangle aria-hidden /> Last run had errors
            </span>
          ) : (
            <span className="hidden items-center gap-1.5 rounded-full border border-line bg-white/4 px-3 py-1 text-xs font-medium text-muted sm:flex">
              <FiClock aria-hidden />
              Next {leg.nextRunAt ? ukDateTime.format(new Date(leg.nextRunAt)) : "—"} UK
            </span>
          )}
          {data.legs.length > 1 && (
            <SegmentedToggle
              label="Market"
              value={leg.id}
              options={data.legs.map((l) => ({ value: l.id, label: l.label }))}
              onChange={setLegId}
            />
          )}
        </div>
      }
    >
      <p className="mb-4 max-w-3xl text-xs text-muted">
        Holds each line while it closes above its 200-day average and sells when it closes below. Checked once a
        day just after each market opens; every position is about 1/{leg.totalSlots} of the account across both
        markets.
        {leg.id === "TREND_200_EU" && data.eodhd
          ? ` UK/EU closes come from EODHD (${data.eodhd.calls}/${data.eodhd.budget} calls used today).`
          : ""}
      </p>
      <LegView leg={leg} />
    </Tile>
  );
}
