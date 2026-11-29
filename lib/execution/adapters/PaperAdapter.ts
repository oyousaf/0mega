import { pool } from "@/lib/db";
import { RISK_CONFIG } from "@/lib/trading/config/riskConfig";
import type {
  AccountSnapshot,
  AdapterCapabilities,
  BrokerOrder,
  BrokerPosition,
  ExecutionAdapter,
  ExecutionResult,
  OrderRequest,
} from "@/lib/execution/types";
import { getWhitelistEntry } from "@/lib/compliance/halaalWhitelist";
import { convert } from "@/lib/marketData/fx";

const PAPER_CURRENCY = "GBP";

/**
 * PaperAdapter
 * -------------------------------------------------
 * Simulated fills at the caller's reference price (the engine already
 * applies the modelled spread). No market data, no DB writes:
 * executionHelpers stays the single source of truth for trade state.
 */
export class PaperAdapter implements ExecutionAdapter {
  readonly id = "paper";

  readonly capabilities: AdapterCapabilities = {
    leverage: false,
    // Only the forex research sandbox may simulate a SELL entry; the
    // guardrails block it for every whitelisted (real) instrument.
    shortSelling: true,
    fractional: true,
    assetClasses: ["forex", "equity", "etf", "etc"],
    simulated: true,
  };

  async getAccount(): Promise<AccountSnapshot> {
    const [{ rows }, { rows: open }] = await Promise.all([
      pool.query(
        `
        SELECT $1::numeric + COALESCE(SUM(realised_pl), 0) AS equity
        FROM paper_trades
        WHERE is_closed = true
        `,
        [RISK_CONFIG.initialEquity],
      ),
      pool.query(`
        SELECT symbol, entry_price, qty
        FROM paper_trades
        WHERE is_closed = false AND market = 'equity'
      `),
    ]);

    const equity = Number(rows[0]?.equity ?? RISK_CONFIG.initialEquity);

    // Open spot notional, converted from each line's trading currency
    // (LSE quotes in pence) into the account currency.
    let invested = 0;
    for (const r of open) {
      const currency = getWhitelistEntry(String(r.symbol))?.exchange.currency ?? PAPER_CURRENCY;
      invested += await convert(Number(r.entry_price) * Number(r.qty), currency, PAPER_CURRENCY);
    }

    return {
      currency: PAPER_CURRENCY,
      cashAvailable: equity - invested,
      cashReserved: 0,
      totalValue: equity,
      investedValue: invested,
      unrealisedPl: 0,
    };
  }

  async getPositions(): Promise<BrokerPosition[]> {
    const { rows } = await pool.query(`
      SELECT symbol, side, qty, entry_price
      FROM paper_trades
      WHERE is_closed = false
    `);
    return rows.map((r) => {
      const signed = (r.side === "SELL" ? -1 : 1) * Number(r.qty);
      return {
        symbol: String(r.symbol),
        brokerTicker: String(r.symbol),
        qty: signed,
        qtyAvailable: Math.max(0, signed),
        avgPrice: Number(r.entry_price),
        currentPrice: Number(r.entry_price),
        instrumentCurrency: getWhitelistEntry(String(r.symbol))?.exchange.currency ?? PAPER_CURRENCY,
        marketValue: Number(r.entry_price) * Number(r.qty),
        unrealisedPl: 0,
      };
    });
  }

  async getPosition(symbol: string): Promise<BrokerPosition | null> {
    const all = await this.getPositions();
    return all.find((p) => p.symbol === symbol) ?? null;
  }

  async getPendingOrders(): Promise<BrokerOrder[]> {
    return [];
  }

  async placeOrder(request: OrderRequest): Promise<ExecutionResult> {
    const price = Number(request.referencePrice);
    if (!(price > 0)) {
      return { success: false, error: "PRICE_UNAVAILABLE", broker: this.id };
    }
    if (!(request.qty > 0)) {
      return { success: false, error: "INVALID_QTY", broker: this.id };
    }

    return {
      success: true,
      orderId: `paper-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      price,
      qty: request.qty,
      broker: this.id,
    };
  }

  async cancelOrder(): Promise<boolean> {
    return true;
  }
}
