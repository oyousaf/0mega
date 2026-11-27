"use client";

import { Trade } from "@/types/trade";
import { analyseBehaviour } from "@/lib/analytics/behaviour";

export default function ForwardTestReview({ trades }: { trades: Trade[] }) {
  const stats = analyseBehaviour(trades);

  return (
    <div className="space-y-3">

      <div className="grid grid-cols-3 gap-4 text-center text-omega-gold">
        <div>
          <p className="text-xs opacity-70">TRADES</p>
          <p className="font-bold">{stats.trades}</p>
        </div>

        <div>
          <p className="text-xs opacity-70">MAX LOSS STREAK</p>
          <p className="font-bold">{stats.maxLossStreak}</p>
        </div>

        <div>
          <p className="text-xs opacity-70">AVG TRADES / DAY</p>
          <p className="font-bold">
            {Number.isFinite(stats.avgTradesPerDay)
              ? stats.avgTradesPerDay.toFixed(2)
              : "0.00"}
          </p>
        </div>
      </div>
    </div>
  );
}
