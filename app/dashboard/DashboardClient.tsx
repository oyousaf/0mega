"use client";

import dynamic from "next/dynamic";
import { useDashboard } from "@/hooks/useDashboard";

import DashboardHeader from "./DashboardHeader";
import Tile from "@/components/bento/Tile";
import { EquityTile, AllocationTile, SurfaceTile } from "@/components/dashboard/bento/VizTiles";
import ComplianceTile from "@/components/dashboard/bento/ComplianceTile";
import { TodayTile, QualityTile, EventTile } from "@/components/dashboard/bento/KpiTiles";
import KronosTile from "@/components/dashboard/bento/KronosTile";
import TrendTile from "@/components/dashboard/bento/TrendTile";
import StrategyLeaderboard from "@/components/dashboard/analytics/StrategyLeaderboard";
import SymbolLeaderboard from "@/components/dashboard/analytics/SymbolLeaderboard";
import StrategyMiniCards from "@/components/dashboard/analytics/StrategyMiniCards";
import MarketBreakdown from "@/components/dashboard/analytics/MarketBreakdown";
import ForwardTestReview from "@/components/dashboard/analytics/ForwardTestReview";
import OpenTradesWidget from "@/components/dashboard/OpenTradesWidget";
import TradeHistoryWidget from "@/components/dashboard/TradeHistoryWidget";
import ScrollToTop from "@/components/ScrollToTop";
import GlobalLoading from "@/app/loading";

const DrawdownChart = dynamic(() => import("@/components/charts/DrawdownChart"), { ssr: false });

export default function DashboardClient() {
  const dashboard = useDashboard(15000);

  if (!dashboard) return <GlobalLoading />;

  const equity = dashboard.equityCurve ?? [];
  const trades = dashboard.tradeHistory ?? [];

  return (
    <>
      <DashboardHeader />

      <main
        tabIndex={-1}
        className="mt-4 grid grid-cols-1 gap-4 px-0 pb-[calc(env(safe-area-inset-bottom)+5rem)] outline-hidden lg:auto-rows-min lg:grid-cols-12"
      >
        <TrendTile index={0} className="lg:col-span-12" />

        <EquityTile index={0} />
        <TodayTile index={1} />
        <QualityTile index={2} />

        <AllocationTile index={3} />
        <ComplianceTile index={4} />

        <SurfaceTile index={5} />

        <Tile index={6} eyebrow="Positions" title="Open trades" className="lg:col-span-6">
          <OpenTradesWidget />
        </Tile>

        <div className="grid content-start gap-4 lg:col-span-6">
          <EventTile index={7} />
          <Tile index={8} eyebrow="Forward test" title="Behaviour review">
            <ForwardTestReview trades={trades} />
          </Tile>
        </div>

        <Tile index={9} eyebrow="Risk" title="Drawdown" className="lg:col-span-7">
          <div className="h-full min-h-52">
            <DrawdownChart data={equity.map((e) => ({ date: e.closed_at, drawdown: e.drawdown ?? 0 }))} />
          </div>
        </Tile>

        <KronosTile index={10} className="lg:col-span-5" />

        <Tile index={11} eyebrow="Strategies" title="Leaderboard" className="lg:col-span-7">
          <StrategyMiniCards trades={trades} />
          <StrategyLeaderboard trades={trades} />
        </Tile>

        <div className="grid content-start gap-4 lg:col-span-5">
          <Tile index={12} eyebrow="Symbols" title="Symbol performance">
            <SymbolLeaderboard trades={trades} />
          </Tile>
          <Tile index={13} eyebrow="Markets" title="Win rate by market">
            <MarketBreakdown trades={trades} />
          </Tile>
        </div>

        <Tile index={14} eyebrow="Ledger" title="Closed trades" className="lg:col-span-12">
          <TradeHistoryWidget />
        </Tile>
      </main>

      <ScrollToTop />
    </>
  );
}
