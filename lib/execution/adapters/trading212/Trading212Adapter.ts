import type {
  AccountSnapshot,
  AdapterCapabilities,
  BrokerOrder,
  BrokerPosition,
  ExecutionAdapter,
  ExecutionResult,
  InstrumentStatus,
  OrderRequest,
} from "@/lib/execution/types";
import {
  t212Env,
  t212Request,
  T212Error,
  type T212AccountSummary,
  type T212Order,
  type T212Position,
} from "./client";
import {
  ensureInstrumentsLoaded,
  isScheduleOpen,
  resolveSymbol,
  resolveTicker,
} from "./instrumentResolver";

/**
 * Trading212Adapter
 * -------------------------------------------------
 * Invest-account spot execution through the Trading 212 public API.
 * - Market orders only, regular session only (extendedHours: false)
 * - SELL is sent as a negative quantity and is re-checked against the
 *   live position immediately before submission (defence in depth: the
 *   guardrails check first, this check runs inside the same lock)
 * - Polls the order until it fills, so callers get a real fill price
 */

const FILL_POLL_MS = 1_000;
const ACCOUNT_TTL_MS = 10_000;

const POSITIONS_TTL_MS = 5_000;

type Cached<T> = { at: number; value: T | null; inflight: Promise<T> | null };

declare global {
  var __OMEGA_T212_ACCOUNT__: Cached<AccountSnapshot> | undefined;
  var __OMEGA_T212_POSITIONS__: Cached<BrokerPosition[]> | undefined;
}

/** Forget cached account and positions (after an order changes them) */
function invalidateAccount() {
  if (globalThis.__OMEGA_T212_ACCOUNT__) globalThis.__OMEGA_T212_ACCOUNT__.at = 0;
  if (globalThis.__OMEGA_T212_POSITIONS__) globalThis.__OMEGA_T212_POSITIONS__.at = 0;
}

/** Share one in-flight request and a short-lived copy between callers */
function cached<T>(cache: Cached<T>, ttlMs: number, load: () => Promise<T>): Promise<T> {
  if (cache.value && Date.now() - cache.at < ttlMs) return Promise.resolve(cache.value);
  cache.inflight ??= load()
    .then((value) => {
      cache.value = value;
      cache.at = Date.now();
      return value;
    })
    .finally(() => {
      cache.inflight = null;
    });
  return cache.inflight;
}
// Practice-mode fills can take well over 20 s (SGE sat unfilled for 20 s on
// 30 November and was cancelled); live fills are usually near-instant.
const FILL_TIMEOUT_MS = 90_000;
const TERMINAL_FAIL = new Set(["CANCELLED", "REJECTED"]);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function toPosition(p: T212Position): BrokerPosition {
  const resolved = resolveTicker(p.instrument.ticker);
  return {
    symbol: resolved?.symbol ?? p.instrument.ticker,
    brokerTicker: p.instrument.ticker,
    isin: p.instrument.isin,
    qty: Number(p.quantity) || 0,
    qtyAvailable: Number(p.quantityAvailableForTrading) || 0,
    avgPrice: Number(p.averagePricePaid) || 0,
    currentPrice: Number(p.currentPrice) || 0,
    instrumentCurrency: p.instrument.currency,
    marketValue: Number(p.walletImpact?.currentValue) || 0,
    unrealisedPl: Number(p.walletImpact?.unrealizedProfitLoss) || 0,
  };
}

function toOrder(o: T212Order): BrokerOrder {
  const qty = Number(o.quantity) || 0;
  return {
    id: String(o.id),
    symbol: resolveTicker(o.ticker)?.symbol ?? null,
    brokerTicker: o.ticker,
    side: o.side ?? (qty < 0 ? "SELL" : "BUY"),
    qty: Math.abs(qty),
    filledQty: Math.abs(Number(o.filledQuantity) || 0),
    status: o.status,
  };
}

function errorText(error: unknown) {
  if (error instanceof T212Error) return `${error.message} ${error.body}`.trim();
  return error instanceof Error ? error.message : String(error);
}

export class Trading212Adapter implements ExecutionAdapter {
  readonly id = `trading212-${t212Env()}`;

  readonly capabilities: AdapterCapabilities = {
    leverage: false,
    shortSelling: false,
    fractional: true,
    assetClasses: ["equity", "etf", "etc"],
    simulated: false,
  };

  instrumentStatus(symbol: string): InstrumentStatus {
    const inst = resolveSymbol(symbol);
    if (!inst) return { available: false, sessionOpen: null };
    return { available: true, sessionOpen: isScheduleOpen(inst.workingScheduleId) };
  }

  /**
   * The account summary is limited to one call per 5 s. Concurrent callers
   * (sizing, the cash guardrail, dashboard polls) share one in-flight
   * request and a short-lived copy; placing an order drops the copy so the
   * next cash check sees the spend.
   */
  getAccount(): Promise<AccountSnapshot> {
    const cache = (globalThis.__OMEGA_T212_ACCOUNT__ ??= { at: 0, value: null, inflight: null });
    return cached(cache, ACCOUNT_TTL_MS, () => this.fetchAccount());
  }

  private async fetchAccount(): Promise<AccountSnapshot> {
    const s = await t212Request<T212AccountSummary>("/equity/account/summary");
    return {
      currency: s.currency,
      cashAvailable: Number(s.cash?.availableToTrade) || 0,
      cashReserved: Number(s.cash?.reservedForOrders) || 0,
      totalValue: Number(s.totalValue) || 0,
      investedValue: Number(s.investments?.currentValue) || 0,
      unrealisedPl: Number(s.investments?.unrealizedProfitLoss) || 0,
    };
  }

  /** All positions; cached for 5 s because dashboard tiles poll it */
  getPositions(): Promise<BrokerPosition[]> {
    const cache = (globalThis.__OMEGA_T212_POSITIONS__ ??= { at: 0, value: null, inflight: null });
    return cached(cache, POSITIONS_TTL_MS, async () => {
      await ensureInstrumentsLoaded();
      const rows = await t212Request<T212Position[]>("/equity/positions");
      return (rows ?? []).map(toPosition);
    });
  }

  async getPosition(symbol: string): Promise<BrokerPosition | null> {
    await ensureInstrumentsLoaded();
    const inst = resolveSymbol(symbol);
    if (!inst) return null;

    const rows = await t212Request<T212Position[]>(
      `/equity/positions?ticker=${encodeURIComponent(inst.ticker)}`,
    );
    const match = (rows ?? []).find((p) => p.instrument.ticker === inst.ticker);
    return match ? toPosition(match) : null;
  }

  async getPendingOrders(): Promise<BrokerOrder[]> {
    await ensureInstrumentsLoaded();
    const rows = await t212Request<T212Order[]>("/equity/orders");
    return (rows ?? []).map(toOrder);
  }

  async cancelOrder(orderId: string): Promise<boolean> {
    try {
      await t212Request(`/equity/orders/${encodeURIComponent(orderId)}`, { method: "DELETE" });
      return true;
    } catch (error) {
      console.warn("[T212_CANCEL_FAILED]", { orderId, error: errorText(error) });
      return false;
    }
  }

  async placeOrder(request: OrderRequest): Promise<ExecutionResult> {
    const broker = this.id;

    try {
      await ensureInstrumentsLoaded();
      const inst = resolveSymbol(request.symbol);
      if (!inst) return { success: false, error: `T212_UNRESOLVED ${request.symbol}`, broker };

      if (request.type !== "MARKET") return { success: false, error: "ORDER_TYPE_UNSUPPORTED", broker };
      if (!(request.qty > 0)) return { success: false, error: "INVALID_QTY", broker };

      let quantity = request.qty;

      if (request.side === "SELL") {
        // Final anti-short check against a fresh position read.
        const position = await this.getPosition(request.symbol);
        const available = position?.qtyAvailable ?? 0;
        if (!(available > 0) || request.qty > available + 1e-9) {
          return {
            success: false,
            error: `SELL_EXCEEDS_HOLDINGS requested=${request.qty} available=${available}`,
            broker,
          };
        }
        quantity = -request.qty;
      }

      // Not idempotent on T212's side: never retry this POST blindly.
      const placed = await t212Request<T212Order>("/equity/orders/market", {
        method: "POST",
        body: { ticker: inst.ticker, quantity, extendedHours: false },
      });
      invalidateAccount();

      return await this.awaitFill(String(placed.id), request);
    } catch (error) {
      return { success: false, error: errorText(error), broker };
    }
  }

  private async awaitFill(orderId: string, request: OrderRequest): Promise<ExecutionResult> {
    const broker = this.id;
    const deadline = Date.now() + FILL_TIMEOUT_MS;

    while (Date.now() < deadline) {
      await sleep(FILL_POLL_MS);

      let order: T212Order;
      try {
        order = await t212Request<T212Order>(`/equity/orders/${orderId}`);
      } catch (error) {
        // A filled order leaves the active list and can 404 here.
        if (error instanceof T212Error && error.status === 404) {
          return this.fillFromPosition(orderId, request);
        }
        throw error;
      }

      const filledQty = Math.abs(Number(order.filledQuantity) || 0);
      const filledValue = Math.abs(Number(order.filledValue) || 0);

      if (order.status === "FILLED" && filledQty > 0) {
        return {
          success: true,
          orderId,
          qty: filledQty,
          price: filledValue > 0 ? filledValue / filledQty : Number(request.referencePrice),
          broker,
        };
      }

      if (TERMINAL_FAIL.has(order.status)) {
        return { success: false, error: `T212_ORDER_${order.status}`, broker };
      }
    }

    const cancelled = await this.cancelOrder(orderId);
    return {
      success: false,
      error: cancelled ? "T212_FILL_TIMEOUT_CANCELLED" : `T212_FILL_TIMEOUT_UNKNOWN order=${orderId}`,
      broker,
    };
  }

  private async fillFromPosition(orderId: string, request: OrderRequest): Promise<ExecutionResult> {
    const position = await this.getPosition(request.symbol);
    const price = position?.currentPrice || Number(request.referencePrice);
    if (!(price > 0)) {
      return { success: false, error: `T212_FILL_UNCONFIRMED order=${orderId}`, broker: this.id };
    }
    return { success: true, orderId, qty: request.qty, price, broker: this.id };
  }
}
