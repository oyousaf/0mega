import { pool } from "@/lib/db";
import { getExecutionAdapter } from "@/lib/execution/router";
import type { OrderSide } from "@/lib/execution/types";
import { getSymbolConfig } from "@/lib/trading/config/symbolConfig";
import { getWhitelistEntry } from "@/lib/compliance/halaalWhitelist";
import { convert } from "@/lib/marketData/fx";
import { lineFeeBps } from "@/lib/market/tradingCosts";

function marketOf(symbol: string): "forex" | "equity" | "crypto" {
  const entry = getWhitelistEntry(symbol);
  if (!entry) return "forex";
  return entry.assetClass === "crypto" ? "crypto" : "equity";
}

/* -------------------------------------------------
TYPES
-------------------------------------------------- */

export type OpenResult =
  | {
      success: true;
      tradeId: number;
    }
  | {
      success: false;
      error: string;
    };

export type CloseResult =
  | {
      success: true;
    }
  | {
      success: false;
      error: string;
    };

/* -------------------------------------------------
HELPERS
-------------------------------------------------- */

function reverseSide(side: OrderSide): OrderSide {
  return side === "BUY" ? "SELL" : "BUY";
}

function assertFinite(value: unknown, errorMessage: string): number {
  const parsed = Number(value);

  if (!Number.isFinite(parsed)) {
    throw new Error(errorMessage);
  }

  return parsed;
}

function assertPositive(value: number, errorMessage: string): void {
  if (!(value > 0)) {
    throw new Error(errorMessage);
  }
}

function cleanZero(value: number): number {
  return Math.abs(value) < 0.0000001 ? 0 : value;
}

function getErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

function validateLevelDistance(params: {
  entry: number;
  level: number;
  label: "SL" | "TP1";
}): void {
  const { entry, level, label } = params;

  assertPositive(entry, "ENTRY_NON_POSITIVE");
  assertPositive(level, `${label}_NON_POSITIVE`);

  const distance = Math.abs(entry - level);

  if (distance < entry * 0.00003) {
    throw new Error(`${label}_TOO_CLOSE`);
  }

  if (distance > entry * 0.5) {
    throw new Error(`${label}_TOO_FAR`);
  }
}

function validateTradeGeometry(params: {
  side: OrderSide;
  entry: number;
  sl: number;
  tp1: number | null;
}): void {
  const { side, entry, sl, tp1 } = params;

  const valid =
    side === "BUY"
      ? sl < entry && (tp1 === null || tp1 > entry)
      : sl > entry && (tp1 === null || tp1 < entry);

  if (!valid) {
    throw new Error(
      [
        "INVALID_GEOMETRY",
        `entry=${entry}`,
        `sl=${sl}`,
        `tp1=${tp1 ?? "null"}`,
        `side=${side}`,
      ].join(" "),
    );
  }
}

/* -------------------------------------------------
SYMBOL-AWARE RISK
-------------------------------------------------- */

/** Amounts are booked in GBP, the account currency. */
async function toGbp(symbol: string, amount: number) {
  const currency = getWhitelistEntry(symbol)?.exchange.currency ?? "GBP";
  return currency === "GBP" ? amount : convert(amount, currency, "GBP");
}

async function calculateRiskAmount(params: {
  symbol: string;
  entry: number;
  sl: number;
  qtyLots: number;
}): Promise<number> {
  // Spot: risk is stop distance × shares, in the line's currency.
  return cleanZero(
    await toGbp(params.symbol, Math.abs(params.entry - params.sl) * params.qtyLots),
  );
}

/* -------------------------------------------------
SYMBOL-AWARE PNL
-------------------------------------------------- */

async function calculateRealisedPl(params: {
  symbol: string;
  side: OrderSide;
  entry: number;
  exit: number;
  qty: number;
}): Promise<number> {
  const priceMove =
    params.side === "BUY"
      ? params.exit - params.entry
      : params.entry - params.exit;

  // Net of modelled fees on both fills (UK stamp duty, Trading 212 FX
  // conversion, Binance taker fee); brokers don't report these per order.
  const entryLine = getWhitelistEntry(params.symbol);
  const openSide = params.side;
  const closeSide = params.side === "BUY" ? "SELL" : "BUY";
  const fees = entryLine
    ? (params.entry * params.qty * lineFeeBps(entryLine, openSide)) / 10_000 +
      (params.exit * params.qty * lineFeeBps(entryLine, closeSide)) / 10_000
    : 0;

  return cleanZero(await toGbp(params.symbol, priceMove * params.qty - fees));
}

/* -------------------------------------------------
OPEN TRADE
-------------------------------------------------- */

export async function executeTradeIntent(intent: {
  signalId: string;
  symbol: string;
  qty: number;
  side: OrderSide;
  /** null for strategies without a stop (daily trend): the whole position is at risk */
  rawSl: number | null;
  rawTp1?: number | null;
  entryPrice?: number;
  strategy?: string;
}): Promise<OpenResult> {
  try {
    if (!getSymbolConfig(intent.symbol) && !getWhitelistEntry(intent.symbol)) {
      return {
        success: false,
        error: `UNSUPPORTED_SYMBOL ${intent.symbol}`,
      };
    }

    const qty = assertFinite(intent.qty, "INVALID_QTY");

    if (!(qty > 0)) {
      return {
        success: false,
        error: "INVALID_QTY",
      };
    }

    const entry = assertFinite(intent.entryPrice, "INVALID_ENTRY");

    const sl = intent.rawSl === null ? null : assertFinite(intent.rawSl, "INVALID_SL");

    const tp1 =
      intent.rawTp1 === null || intent.rawTp1 === undefined
        ? null
        : assertFinite(intent.rawTp1, "INVALID_TP");

    if (sl !== null) {
      validateLevelDistance({
        entry,
        level: sl,
        label: "SL",
      });

      if (tp1 !== null) {
        validateLevelDistance({
          entry,
          level: tp1,
          label: "TP1",
        });
      }

      validateTradeGeometry({
        side: intent.side,
        entry,
        sl,
        tp1,
      });
    }

    const adapter = getExecutionAdapter(intent.symbol);

    const brokerResult = await adapter.placeOrder({
      symbol: intent.symbol,
      side: intent.side,
      qty,
      type: "MARKET",
      referencePrice: entry,
      clientTag: intent.signalId,
    });

    if (!brokerResult.success) {
      return {
        success: false,
        error: brokerResult.error,
      };
    }

    // A real broker's fill is the truth; the simulator fills at `entry`.
    const filledQty = brokerResult.qty;
    const filledEntry = brokerResult.price;

    const riskAmount = await calculateRiskAmount({
      symbol: intent.symbol,
      entry: filledEntry,
      sl: sl ?? 0,
      qtyLots: filledQty,
    });

    const rr =
      tp1 === null || sl === null
        ? null
        : Math.abs(tp1 - filledEntry) / Math.abs(filledEntry - sl);

    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      const { rows } = await client.query(
        `
        INSERT INTO paper_trades (
          signal_id,
          symbol,
          side,
          entry_price,
          qty,
          sl,
          tp1,
          rr,
          risk_amount,
          is_closed,
          realised_pl,
          market,
          broker,
          strategy
        )
        VALUES (
          $1,$2,$3,$4,$5,$6,$7,$8,$9,
          false,
          NULL,
          $10,
          $11,
          $12
        )
        RETURNING id
        `,
        [
          intent.signalId,
          intent.symbol,
          intent.side,
          filledEntry,
          filledQty,
          sl,
          tp1,
          rr,
          riskAmount,
          marketOf(intent.symbol),
          brokerResult.broker,
          intent.strategy ?? "MARKET_STRUCTURE",
        ],
      );

      const tradeId = assertFinite(rows[0]?.id, "TRADE_ID_MISSING");

      await client.query(
        `
        INSERT INTO trade_executions (
          trade_id,
          side,
          qty,
          price,
          broker,
          order_id,
          status,
          risk_amount,
          error,
          timestamp
        )
        VALUES (
          $1,$2,$3,$4,
          $7,
          $5,
          'FILLED',
          $6,
          NULL,
          NOW()
        )
        `,
        [
          tradeId,
          intent.side,
          filledQty,
          filledEntry,
          brokerResult.orderId,
          riskAmount,
          brokerResult.broker,
        ],
      );

      await client.query("COMMIT");

      return {
        success: true,
        tradeId,
      };
    } catch (error: unknown) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  } catch (error: unknown) {
    return {
      success: false,
      error: getErrorMessage(error, "OPEN_FAILED"),
    };
  }
}

/* -------------------------------------------------
CLOSE TRADE
-------------------------------------------------- */

export async function closeTrade(
  tradeId: number,
  reason: "SL_HIT" | "TP_HIT" | "MANUAL" | "TREND_EXIT" | "DIVEST",
  exitPrice: number,
): Promise<CloseResult> {
  const client = await pool.connect();

  try {
    const id = assertFinite(tradeId, "INVALID_TRADE_ID");

    const exit = assertFinite(exitPrice, "INVALID_EXIT_PRICE");

    await client.query("BEGIN");

    const { rows } = await client.query(
      `
      SELECT
        id,
        symbol,
        side,
        qty,
        entry_price,
        risk_amount,
        broker
      FROM paper_trades
      WHERE id = $1
        AND is_closed = false
      FOR UPDATE
      `,
      [id],
    );

    if (!rows.length) {
      await client.query("ROLLBACK");

      return {
        success: false,
        error: "TRADE_ALREADY_CLOSED",
      };
    }

    const trade = rows[0];

    const symbol = String(trade.symbol);

    const side = String(trade.side) as OrderSide;

    const qty = assertFinite(trade.qty, "INVALID_QTY");

    const entry = assertFinite(trade.entry_price, "INVALID_ENTRY_PRICE");

    // Route the closing order through the same guarded adapter. For a real
    // broker this sells the long (never more than is held); its fill price
    // replaces the modelled exit.
    const adapter = getExecutionAdapter(symbol);
    let exitFill = exit;
    let closeOrderId: string | null = null;
    const closeBroker = String(trade.broker ?? adapter.id);

    if (!adapter.capabilities.simulated) {
      const closeResult = await adapter.placeOrder({
        symbol,
        side: reverseSide(side),
        qty,
        type: "MARKET",
        referencePrice: exit,
        clientTag: `close-${id}`,
      });

      if (!closeResult.success) {
        await client.query("ROLLBACK");
        return { success: false, error: closeResult.error };
      }

      exitFill = closeResult.price;
      closeOrderId = closeResult.orderId;
    }

    const realisedPl = await calculateRealisedPl({
      symbol,
      side,
      entry,
      exit: exitFill,
      qty,
    });

    const updateResult = await client.query(
      `
      UPDATE paper_trades
      SET
        is_closed = true,
        realised_pl = $1,
        exit_price = $2,
        exit_reason = $3,
        closed_at = NOW()
      WHERE id = $4
        AND is_closed = false
      `,
      [realisedPl, exitFill, reason, id],
    );

    if (updateResult.rowCount !== 1) {
      await client.query("ROLLBACK");

      return {
        success: false,
        error: "CLOSE_UPDATE_FAILED",
      };
    }

    await client.query(
      `
      INSERT INTO trade_executions (
        trade_id,
        signal_id,
        side,
        qty,
        price,
        broker,
        order_id,
        status,
        risk_amount,
        timestamp
      )
      VALUES (
        $1,
        NULL,
        $2,
        $3,
        $4,
        $6,
        $7,
        'FILLED',
        $5,
        NOW()
      )
      `,
      [id, reverseSide(side), qty, exitFill, trade.risk_amount, closeBroker, closeOrderId],
    );

    await client.query("COMMIT");

    return {
      success: true,
    };
  } catch (error: unknown) {
    try {
      await client.query("ROLLBACK");
    } catch (rollbackError) {
      console.error("[CLOSE_ROLLBACK_FAILED]", rollbackError);
    }

    return {
      success: false,
      error: getErrorMessage(error, "CLOSE_FAILED"),
    };
  } finally {
    client.release();
  }
}
