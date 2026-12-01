import { NextResponse } from "next/server";
import { pool } from "@/lib/db";
import { RISK_CONFIG } from "@/lib/trading/config/riskConfig";
import { getWhitelistEntry } from "@/lib/compliance/halaalWhitelist";
import { getQuote } from "@/lib/marketData/quotes";
import { convert } from "@/lib/marketData/fx";
import { primaryAdapter } from "@/lib/execution/router";
import type { BrokerPosition } from "@/lib/execution/types";
import { computeTrendState, LEGS, type TrendRow } from "@/lib/strategies/trend200";

/** Trend 200 exit levels: each line is sold on a close below its lower band */
async function exitLevels(): Promise<Map<string, TrendRow>> {
  const out = new Map<string, TrendRow>();
  for (const leg of LEGS) {
    try {
      for (const r of (await computeTrendState(leg.id)).rows) out.set(r.symbol, r);
    } catch (err) {
      console.warn("[OPEN_TRADES_EXIT_LEVELS_FAILED]", leg.id, err instanceof Error ? err.message : err);
    }
  }
  return out;
}

/**
 * The broker's own positions: one call marks every line it holds, in the
 * line's currency, with P&L already in GBP. Polling a quote feed per
 * symbol tripped Finnhub's 60-a-minute limit once 30 lines were held.
 */
async function brokerPositions(): Promise<Map<string, BrokerPosition>> {
  try {
    const adapter = primaryAdapter();
    if (adapter.capabilities.simulated) return new Map();
    return new Map((await adapter.getPositions()).map((p) => [p.symbol, p]));
  } catch (err) {
    console.warn("[OPEN_TRADES_BROKER_MARKS_FAILED]", err instanceof Error ? err.message : err);
    return new Map();
  }
}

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
  if (entry && entry.region !== "US" && entry.assetClass !== "crypto") return null;

  const asset =
    entry?.assetClass === "crypto"
      ? "crypto"
      : entry
        ? "stock"
        : /^[A-Z]{6}$/.test(symbol)
          ? "forex"
          : "crypto";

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

    const [broker, levels] = await Promise.all([brokerPositions(), exitLevels()]);

    const positions = await Promise.all(
      rows.map(async (t) => {
        const entry = Number(t.entry_price);
        const qty = Number(t.qty);
        const held = broker.get(t.symbol);

        let mark: number | null;
        let unrealised: number | null;
        if (held && held.qty > 0 && held.currentPrice > 0) {
          mark = held.currentPrice;
          unrealised = held.unrealisedPl * (qty / held.qty);
        } else {
          mark = await getMarkPrice(t.symbol);
          unrealised = mark != null ? await calculatePnL(t.symbol, t.side, entry, mark, qty) : null;
        }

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
          // The stop for Trend 200: a close below this (the 200-day
          // average less the buffer band) sells the line.
          exit_level: levels.get(t.symbol)?.sellLevel ?? null,
          cushion_pct: (() => {
            const level = levels.get(t.symbol)?.sellLevel;
            const px = mark ?? levels.get(t.symbol)?.close;
            return level && px ? (px / level - 1) * 100 : null;
          })(),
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
