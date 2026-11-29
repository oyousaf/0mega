/**
 * Execution layer contract
 * -------------------------------------------------
 * Order execution only. Market data (quotes, candles, streaming) lives in
 * lib/marketData and never goes through an adapter, so a slow or
 * rate-limited broker API can't stall price loops.
 */

import type { AssetClass } from "@/lib/compliance/halaalWhitelist";

export type OrderSide = "BUY" | "SELL";

export type OrderRequest = {
  /** Omega symbol (whitelist symbol, or a forex pair for the paper sandbox) */
  symbol: string;
  side: OrderSide;
  /** Always positive. Adapters translate SELL into their own convention. */
  qty: number;
  type: "MARKET";
  /** Expected fill in instrument currency; required for cash checks on buys */
  referencePrice?: number;
  /** Must be undefined or 1. Anything else is rejected by the guardrails. */
  leverage?: number;
  clientTag?: string;
};

export type ExecutionResult =
  | {
      success: true;
      orderId: string;
      price: number;
      qty: number;
      broker: string;
    }
  | {
      success: false;
      error: string;
      broker: string;
    };

export type AccountSnapshot = {
  currency: string;
  /** Settled cash that can fund a buy right now */
  cashAvailable: number;
  cashReserved: number;
  totalValue: number;
  investedValue: number;
  unrealisedPl: number;
};

export type BrokerPosition = {
  symbol: string;
  brokerTicker: string;
  isin?: string;
  qty: number;
  /** Quantity that can be sold now (excludes pies and pending sells) */
  qtyAvailable: number;
  avgPrice: number;
  currentPrice: number;
  instrumentCurrency: string;
  /** Value in the account currency */
  marketValue: number;
  unrealisedPl: number;
};

export type BrokerOrder = {
  id: string;
  symbol: string | null;
  brokerTicker: string;
  side: OrderSide;
  qty: number;
  filledQty: number;
  status: string;
};

export type AdapterCapabilities = {
  /** Spot only. No adapter in this system may report true. */
  leverage: false;
  shortSelling: boolean;
  fractional: boolean;
  assetClasses: readonly (AssetClass | "forex")[];
  /** Simulated execution: no real or demo broker behind it */
  simulated: boolean;
};

export type InstrumentStatus = {
  /** The broker offers this instrument */
  available: boolean;
  /** Broker's own trading schedule; null = unknown, fall back to the clock */
  sessionOpen: boolean | null;
};

export interface ExecutionAdapter {
  readonly id: string;
  readonly capabilities: AdapterCapabilities;

  /** Real brokers only: whether the broker lists and is trading the symbol */
  instrumentStatus?(symbol: string): InstrumentStatus;

  getAccount(): Promise<AccountSnapshot>;
  getPositions(): Promise<BrokerPosition[]>;
  getPosition(symbol: string): Promise<BrokerPosition | null>;
  getPendingOrders(): Promise<BrokerOrder[]>;

  placeOrder(request: OrderRequest): Promise<ExecutionResult>;
  cancelOrder(orderId: string): Promise<boolean>;
}
