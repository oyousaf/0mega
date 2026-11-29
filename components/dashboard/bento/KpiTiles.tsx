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

const gbp = (v: number) =>
  `${v < 0 ? "−" : v > 0 ? "+" : ""}£${Math.abs(v).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** Closed-trade performance at a glance */
export function PerformanceTile({ index, className = "lg:col-span-12" }: { index: number; className?: string }) {
  const m = useDashboard(15_000)?.metrics;
  const n = Number(m?.closedTrades ?? 0);
  const winRate = Number(m?.winRate ?? 0);
  const pf = Number(m?.profitFactor ?? 0);
  const avgPl = Number(m?.avgPl ?? 0);
  const avgWin = m?.avgWin ?? null;
  const avgLoss = m?.avgLoss ?? null;
  const rr = avgWin !== null && avgLoss !== null && avgLoss < 0 ? avgWin / Math.abs(avgLoss) : null;
  const none = n === 0;

  return (
    <Tile index={index} eyebrow="All closed trades" title="Performance" className={className}>
      <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-5">
        <Stat label="Closed trades" value={n} />
        <Stat label="Win rate" value={none ? "—" : `${winRate.toFixed(1)}%`} hint="share of trades closed in profit" />
        <Stat
          label="Expectancy"
          value={none ? "—" : gbp(avgPl)}
          tone={none ? "default" : avgPl > 0 ? "up" : avgPl < 0 ? "down" : "default"}
          hint={
            m?.avgReturnPct !== null && m?.avgReturnPct !== undefined
              ? `average per trade · ${m.avgReturnPct >= 0 ? "+" : ""}${m.avgReturnPct.toFixed(2)}% of the position`
              : "average profit per trade"
          }
        />
        <Stat
          label="Profit factor"
          value={none || pf === 0 ? "—" : pf.toFixed(2)}
          tone={none ? "default" : pf >= 1.2 ? "up" : pf > 0 && pf < 1 ? "down" : "default"}
          hint="total won ÷ total lost"
        />
        <Stat
          label="RR (avg win : loss)"
          value={rr === null ? "—" : `${rr.toFixed(2)} : 1`}
          tone={rr === null ? "default" : rr >= 1 ? "up" : "warn"}
          hint={avgWin !== null && avgLoss !== null ? `${gbp(avgWin)} vs ${gbp(avgLoss)}` : "no stop-loss, so measured on results"}
        />
      </div>
    </Tile>
  );
}
