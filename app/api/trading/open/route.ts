import { NextResponse } from "next/server";
import { pool } from "@/lib/db";
import { RISK_CONFIG } from "@/lib/trading/config/riskConfig";
import { getSymbolConfig } from "@/lib/trading/config/symbolConfig";
import { getWhitelistEntry } from "@/lib/compliance/halalWhitelist";
import { getQuote } from "@/lib/marketData/quotes";
import { convert } from "@/lib/marketData/fx";

/* ---------------------------------------------
   CONFIG (aligned with trading engine)
--------------------------------------------- */

const ACCOUNT_BALANCE = RISK_CONFIG.initialEquity;

type OpenTradeRow = {
  trade_id: number;
  symbol: string;
  side: "BUY" | "SELL";
  entry_price: number;
  qty: number;
  opened_at: string;
  sl: number | null;
  tp1: number | null;
  rr: number | null;
};

/* ---------------------------------------------
   PRICE RESOLVER
   Direct in-process quotes. Fetching this server's own /api/prices
   over HTTP returned 401 behind the Basic Auth proxy in production.
--------------------------------------------- */

async function getMarkPrice(symbol: string): Promise<number | null> {
  const entry = getWhitelistEntry(symbol);

  // The stock quote feeds (Finnhub/Polygon) are US-only: "AZN" or "ASML"
  // there is the US ADR in USD, not the LSE/Euronext line held here.
  if (entry && entry.region !== "US") return null;

  const asset = entry ? "stock" : /^[A-Z]{6}$/.test(symbol) ? "forex" : "crypto";

  try {
    return (await getQuote(symbol, asset)).price;
  } catch {
    // Logged once in getQuote; the UI shows "—" for a missing mark.
    return null;
  }
}

/* ---------------------------------------------
   PNL CALCULATOR
--------------------------------------------- */

async function calculatePnL(
  symbol: string,
  side: "BUY" | "SELL",
  entry: number,
  mark: number,
  qty: number,
) {
  const diff = side === "BUY" ? mark - entry : entry - mark;
  const config = getSymbolConfig(symbol);

  if (config) return (diff / config.pipSize) * qty * config.pipValuePerLot;

  // Spot instruments: price move in the line's currency, shown in GBP.
  const currency = getWhitelistEntry(symbol)?.exchange.currency ?? "GBP";
  try {
    return await convert(diff * qty, currency, "GBP");
  } catch {
    return null;
  }
}

/* ---------------------------------------------
   OPEN TRADES ROUTE
--------------------------------------------- */

export async function GET() {
  try {
    const { rows } = await pool.query<OpenTradeRow>(`
      SELECT
        id AS trade_id,
        symbol,
        side,
        entry_price,
        qty,
        opened_at,
        sl,
        tp1,
        rr
      FROM paper_trades
      WHERE is_closed = false
      ORDER BY opened_at DESC
    `);

    const positions = await Promise.all(
      rows.map(async (t) => {
        const entry = Number(t.entry_price);
        const qty = Number(t.qty);

        const mark = await getMarkPrice(t.symbol);

        const unrealised =
          mark != null ? await calculatePnL(t.symbol, t.side, entry, mark, qty) : null;

        return {
          trade_id: Number(t.trade_id),
          symbol: t.symbol,
          side: t.side,
          entry_price: entry,
          qty,
          opened_at: t.opened_at,
          sl: t.sl != null ? Number(t.sl) : null,
          tp1: t.tp1 != null ? Number(t.tp1) : null,
          rr: t.rr != null ? Number(t.rr) : null,
          mark_price: mark,
          unrealised_pl: unrealised,
        };
      }),
    );

    return NextResponse.json({
      positions,
      balance: ACCOUNT_BALANCE,
    });
  } catch (err: unknown) {
    console.error("Open trades route failed", err);

    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Positions unavailable" },
      { status: 500 },
    );
  }
}
