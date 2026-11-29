"use client";

import Tile, { Stat } from "@/components/bento/Tile";
import { useDashboard } from "@/hooks/useDashboard";

/** Engine status for today: risk budget, trade counts, trading state */
export function TodayTile({ index }: { index: number }) {
  const engine = useDashboard(15_000)?.engine;
  const lossUsed = Math.min(100, Math.max(0, Number(engine?.lossUsedPct ?? 0)));
  const allowed = Boolean(engine?.tradingAllowed);
  const running = Boolean(engine?.running);

  return (
    <Tile index={index} eyebrow="Today" title="Engine" className="lg:col-span-4">
      <div className="grid grid-cols-2 gap-4">
        <Stat label="Status" value={allowed ? "Trading" : "Frozen"} tone={allowed ? "up" : "down"} hint={running ? "loop running" : "loop idle"} />
        <Stat label="Open" value={Number(engine?.openTrades ?? 0)} />
        <Stat
          label="Opened today"
          value={Number(engine?.tradesToday ?? 0)}
          hint={`${Number(engine?.closedToday ?? 0)} closed · cap ${Number(engine?.maxTradesPerDay ?? 25)}`}
        />
        <Stat
          label="Loss budget used"
          value={`${lossUsed.toFixed(1)}%`}
          tone={lossUsed >= 80 ? "down" : lossUsed >= 50 ? "warn" : "default"}
        />
      </div>
      <div
        className="mt-4 h-1.5 overflow-hidden rounded-full bg-white/6"
        role="meter"
        aria-label="Daily loss budget used"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(lossUsed)}
      >
        <div
          className={`h-full rounded-full transition-[width] duration-700 ${lossUsed >= 80 ? "bg-down" : lossUsed >= 50 ? "bg-warn" : "bg-gold"}`}
          style={{ width: `${lossUsed}%` }}
        />
      </div>
    </Tile>
  );
}

/** Strategy quality metrics across all closed trades */
export function QualityTile({ index }: { index: number }) {
  const m = useDashboard(15_000)?.metrics;
  const pf = Number(m?.profitFactor ?? 0);
  const exp = Number(m?.expectancy ?? 0);

  return (
    <Tile index={index} eyebrow="All closed trades" title="Edge" className="lg:col-span-4">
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
