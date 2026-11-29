"use client";

import Tile, { Stat } from "@/components/bento/Tile";
import { useDashboard } from "@/hooks/useDashboard";
import { usePolling } from "@/hooks/usePolling";
import { RunStatus } from "@/components/dashboard/bento/TrendTile";
import type { TrendPayload } from "@/types/api";

/** Today at a glance: is it trading, what's held, and how today's runs went */
export function TodayTile({ index, className = "lg:col-span-4" }: { index: number; className?: string }) {
  const engine = useDashboard(15_000)?.engine;
  const { data: trend } = usePolling<TrendPayload>("/api/strategy/trend", 60_000);
  const allowed = Boolean(engine?.tradingAllowed);

  return (
    <Tile index={index} eyebrow="Today" title="Status" className={className}>
      <div className="grid grid-cols-2 gap-4">
        <Stat
          label="Automation"
          value={allowed ? "On" : "Paused"}
          tone={allowed ? "up" : "warn"}
          hint={allowed ? "trades on schedule" : "no orders will be placed"}
        />
        <Stat label="Positions held" value={Number(engine?.openTrades ?? 0)} />
        <Stat label="Bought today" value={Number(engine?.tradesToday ?? 0)} />
        <Stat label="Sold today" value={Number(engine?.closedToday ?? 0)} />
      </div>

      <div className="mt-5 border-t border-line pt-4">
        <p className="mb-2 text-[0.65rem] font-medium uppercase tracking-[0.2em] text-muted">Daily runs</p>
        <div className="grid gap-1.5 text-xs" aria-label="Run status by market">
          {trend?.legs.length ? (
            trend.legs.map((leg) => <RunStatus key={leg.id} leg={leg} />)
          ) : (
            <span className="text-muted">No markets scheduled.</span>
          )}
        </div>
      </div>
    </Tile>
  );
}

/** Strategy quality metrics across all closed trades */
export function QualityTile({ index, className = "lg:col-span-4" }: { index: number; className?: string }) {
  const m = useDashboard(15_000)?.metrics;
  const pf = Number(m?.profitFactor ?? 0);
  const exp = Number(m?.expectancy ?? 0);

  return (
    <Tile index={index} eyebrow="All closed trades" title="Edge" className={className}>
      <div className="grid grid-cols-2 gap-4">
        <Stat label="Win rate" value={`${m?.winRate ?? 0}%`} />
        <Stat label="Expectancy" value={`${exp.toFixed(2)}R`} tone={exp > 0 ? "up" : exp < 0 ? "down" : "default"} />
        <Stat label="Profit factor" value={pf.toFixed(2)} tone={pf >= 1.2 ? "up" : pf > 0 && pf < 1 ? "down" : "default"} />
        <Stat label="Halaal ratio" value={`${m?.halaalRatio ?? 100}%`} tone="gold" />
      </div>
    </Tile>
  );
}

/** Next high-impact event and whether entries are paused */
export function EventTile({ index, className = "" }: { index: number; className?: string }) {
  const events = useDashboard(15_000)?.marketEvents ?? [];
  const next = events[0];
  const fmt = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "Europe/London" });

  return (
    <Tile index={index} eyebrow="Event risk" title={next ? `${next.currency} · ${next.title}` : "No scheduled blackouts"} className={className}>
      {next ? (
        <div className="space-y-2 text-sm">
          <p className="font-mono text-xs tabular-nums text-muted">
            {fmt.format(new Date(next.starts_at))} – {fmt.format(new Date(next.ends_at))} UK
          </p>
          <span
            className={`inline-flex rounded-full px-3 py-1 text-xs font-semibold ${
              next.is_active ? "bg-down/15 text-down" : "bg-warn/10 text-warn"
            }`}
          >
            {next.is_active ? "Entry block active" : "Scheduled · entries pause ±15 min"}
          </span>
        </div>
      ) : (
        <p className="text-sm text-muted">Entries are not paused for news.</p>
      )}
    </Tile>
  );
}
