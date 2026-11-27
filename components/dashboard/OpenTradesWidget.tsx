"use client";

import { Card, CardContent, Typography } from "@mui/material";
import { fmtPrice, fmtQty, fmtPnL } from "@/lib/format";
import {
  useDashboard,
  type DashboardPayload,
  type OpenTrade,
} from "@/hooks/useDashboard";
import { usePolling } from "@/hooks/usePolling";

export default function OpenTradesWidget() {
  const data = useDashboard(15000) as DashboardPayload | null;

  // /api/trading/open adds mark prices and unrealised P&L; fall back to
  // the dashboard rows (no marks) until it answers.
  const { data: live } = usePolling<{ positions: OpenTrade[] }>("/api/trading/open", 15_000);
  const trades: OpenTrade[] = live?.positions ?? data?.openTrades ?? [];

  return (
    <Card
      sx={{
        background: "transparent",
        border: "none",
        boxShadow: "none",
        borderRadius: "1rem",
      }}
    >
      <CardContent className="p-0! text-omega-gold">

        {trades.length === 0 && (
          <Typography sx={{ textAlign: "center", opacity: 0.7 }}>
            No open trades
          </Typography>
        )}

        <div className="space-y-2">
          {trades.map((t) => {
            const pnl = t.unrealised_pl;

            const pnlColor =
              pnl == null
                ? "opacity-60"
                : pnl > 0
                  ? "text-green-400"
                  : pnl < 0
                    ? "text-red-400"
                    : "opacity-60";

            return (
              <div
                key={`${t.trade_id}-${t.opened_at}`}
                className="flex flex-col gap-2 rounded-2xl border border-line bg-black/20 px-3 py-2"
              >
                <div className="flex justify-between items-center">
                  <div className="font-semibold">{t.symbol}</div>

                  <div className="text-xs opacity-70">
                    {t.side} • Qty {fmtQty(t.qty)}
                  </div>
                </div>

                <div className="grid grid-cols-3 gap-2 text-xs">
                  <div>
                    <div className="opacity-50">Entry</div>
                    <div className="font-semibold">
                      {fmtPrice(t.entry_price, t.symbol)}
                    </div>
                  </div>

                  <div>
                    <div className="opacity-50">SL</div>
                    <div className="font-semibold">
                      {t.sl != null ? fmtPrice(t.sl, t.symbol) : "—"}
                    </div>
                  </div>

                  <div>
                    <div className="opacity-50">TP</div>
                    <div className="font-semibold">
                      {t.tp1 != null ? fmtPrice(t.tp1, t.symbol) : "—"}
                    </div>
                  </div>
                </div>

                <div className="flex justify-between items-end text-xs">
                  <div className="opacity-60">
                    Mark{" "}
                    {t.mark_price != null
                      ? fmtPrice(t.mark_price, t.symbol)
                      : "—"}
                  </div>

                  <div className={`font-bold ${pnlColor}`}>
                    {pnl != null ? fmtPnL(pnl) : "—"}
                    <div className="text-[0.65rem] opacity-60">unrealised</div>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </CardContent>
    </Card>
  );
}
