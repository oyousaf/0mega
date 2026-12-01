"use client";

import dynamic from "next/dynamic";
import { useDashboard } from "@/hooks/useDashboard";

import DashboardHeader from "./DashboardHeader";
import Tile from "@/components/bento/Tile";
import { EquityTile, AllocationTile, SurfaceTile } from "@/components/dashboard/bento/VizTiles";
import ComplianceTile from "@/components/dashboard/bento/ComplianceTile";
import { TodayTile, PerformanceTile } from "@/components/dashboard/bento/KpiTiles";
import KronosTile from "@/components/dashboard/bento/KronosTile";
import BenchmarkTile from "@/components/dashboard/bento/BenchmarkTile";
import TrendTile from "@/components/dashboard/bento/TrendTile";
import OpenTradesWidget from "@/components/dashboard/OpenTradesWidget";
import TradeHistoryWidget from "@/components/dashboard/TradeHistoryWidget";
import ScrollToTop from "@/components/ScrollToTop";
import GlobalLoading from "@/app/loading";

const DrawdownChart = dynamic(() => import("@/components/charts/DrawdownChart"), { ssr: false });

/** Full-width label that opens each section of the page */
function Section({ id, title, note }: { id: string; title: string; note?: string }) {
  return (
    <h2 id={id} className="mt-6 flex items-baseline gap-3 px-1 first:mt-0 lg:col-span-12">
      <span className="text-xs font-semibold uppercase tracking-[0.22em] text-gold">{title}</span>
      {note && <span className="text-xs text-muted">{note}</span>}
    </h2>
  );
}

/**
 * Page order follows the morning check:
 *   1. Today        is it on, how did today's runs go, how's the account,
 *                   win rate / expectancy / profit factor, and Omega vs
 *                   holding the MSCI World Islamic ETF
 *   2. Portfolio    what's held and where
 *   3. Strategy     the Trend 200 signals driving tomorrow's trades
 *   4. History      what has closed, and the drawdown it caused
 *   5. Compliance   whitelist, guardrails, purification
 *   6. Research     momentum surface, Kronos shadow forecasts
 */
export default function DashboardClient() {
  const dashboard = useDashboard(15000);

  if (!dashboard) return <GlobalLoading />;

  const equity = dashboard.equityCurve ?? [];

  return (
    <>
      <DashboardHeader />

      <main
        tabIndex={-1}
        className="mt-4 grid grid-cols-1 gap-4 px-0 pb-[calc(env(safe-area-inset-bottom)+5rem)] outline-hidden lg:auto-rows-min lg:grid-cols-12"
      >
        <Section id="today" title="Today" />
        <TodayTile index={0} className="lg:col-span-4" />
        <EquityTile index={1} className="lg:col-span-8" />
        <PerformanceTile index={2} className="lg:col-span-12" />
        <BenchmarkTile index={3} className="lg:col-span-12" />

        <Section id="portfolio" title="Portfolio" />
        <Tile index={4} eyebrow="Positions" title="Open positions" className="lg:col-span-7">
          <OpenTradesWidget />
        </Tile>
        <AllocationTile index={5} className="lg:col-span-5" />

        <Section id="strategy" title="Strategy" note="what the next daily runs will act on" />
        <TrendTile index={6} className="lg:col-span-12" />

        <Section id="history" title="History" />
        <Tile index={7} eyebrow="Ledger" title="Closed trades" className="lg:col-span-7">
          <TradeHistoryWidget />
        </Tile>
        <Tile index={8} eyebrow="Risk" title="Drawdown" className="lg:col-span-5">
          <div className="h-full min-h-52">
            <DrawdownChart data={equity.map((e) => ({ date: e.closed_at, drawdown: e.drawdown ?? 0 }))} />
          </div>
        </Tile>

        <Section id="compliance" title="Compliance" />
        <ComplianceTile index={9} className="lg:col-span-12" />

        <Section id="research" title="Research" note="not used for trading" />
        <SurfaceTile index={10} className="lg:col-span-8" />
        <KronosTile index={11} className="lg:col-span-4" />

      </main>

      <ScrollToTop />
    </>
  );
}
