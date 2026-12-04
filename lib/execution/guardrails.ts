import {
  getWhitelistEntry,
  type WhitelistEntry,
} from "@/lib/compliance/halaalWhitelist";
import { bothSayOpen, isSessionOpen } from "@/lib/market/sessions";
import { convert } from "@/lib/marketData/fx";
import { resolveSymbol } from "@/lib/execution/adapters/trading212/instrumentResolver";
import type {
  ExecutionAdapter,
  ExecutionResult,
  OrderRequest,
} from "@/lib/execution/types";

/**
 * Strict 1x spot guardrails
 * -------------------------------------------------
 * Wraps any adapter. Every order must pass, in order:
 *   1. Whitelist        on halaalWhitelist.ts and enabled
 *   2. No leverage      leverage undefined or 1, adapter reports no leverage
 *   3. Asset support    adapter supports the asset class
 *   4. Session          regular session open (clock and T212 schedule agree)
 *   5. BUY cash         cost + buffer <= settled cash available to trade
 *   6. BUY size         stays under the broker's max open quantity
 *   7. SELL holdings    qty <= long holdings minus pending sells
 *                       (a SELL can only reduce a long, never open a short)
 *
 * Orders are serialised per adapter so two concurrent orders can't both
 * pass the cash or holdings check against the same balance.
 */

const CASH_BUFFER = Number(process.env.OMEGA_CASH_BUFFER_PCT ?? 1) / 100;

export type GuardRejection = {
  at: number;
  symbol: string;
  side: string;
  qty: number;
  reason: string;
  broker: string;
};

const MAX_LOG = 50;

declare global {
  var __OMEGA_GUARD_LOG__: GuardRejection[] | undefined;
  var __OMEGA_GUARD_STATS__: { checked: number; passed: number; blocked: number } | undefined;
}

function log() {
  globalThis.__OMEGA_GUARD_LOG__ ??= [];
  return globalThis.__OMEGA_GUARD_LOG__;
}

function stats() {
  globalThis.__OMEGA_GUARD_STATS__ ??= { checked: 0, passed: 0, blocked: 0 };
  return globalThis.__OMEGA_GUARD_STATS__;
}

export function guardActivity() {
  return { ...stats(), recent: [...log()].reverse() };
}

/**
 * Forex research sandbox: lets simulated forex orders bypass the whitelist.
 * Off by default since the engine dropped forex (November 2026); only
 * OMEGA_FOREX_SANDBOX=true turns it back on.
 */
export function forexSandboxEnabled() {
  return process.env.OMEGA_FOREX_SANDBOX?.trim().toLowerCase() === "true";
}

function isForexPair(symbol: string) {
  return /^[A-Z]{6}$/.test(symbol) && !getWhitelistEntry(symbol);
}

type Check = { ok: true } | { ok: false; reason: string };

const pass: Check = { ok: true };
const fail = (reason: string): Check => ({ ok: false, reason });

function sessionOpenFor(entry: WhitelistEntry, adapter: ExecutionAdapter): boolean {
  if (adapter.capabilities.simulated) return isSessionOpen(entry.session);
  return bothSayOpen(adapter.instrumentStatus?.(entry.symbol).sessionOpen ?? null, entry.session);
}

export class GuardedAdapter implements ExecutionAdapter {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly inner: ExecutionAdapter) {}

  get id() {
    return this.inner.id;
  }

  get capabilities() {
    return this.inner.capabilities;
  }

  instrumentStatus(symbol: string) {
    return this.inner.instrumentStatus?.(symbol) ?? { available: true, sessionOpen: null };
  }

  getAccount() {
    return this.inner.getAccount();
  }

  getPositions() {
    return this.inner.getPositions();
  }

  getPosition(symbol: string) {
    return this.inner.getPosition(symbol);
  }

  getPendingOrders() {
    return this.inner.getPendingOrders();
  }

  cancelOrder(orderId: string) {
    return this.inner.cancelOrder(orderId);
  }

  placeOrder(request: OrderRequest): Promise<ExecutionResult> {
    const run = () => this.checkedPlace(request);
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => undefined);
    return result;
  }

  private async checkedPlace(raw: OrderRequest): Promise<ExecutionResult> {
    const request = { ...raw, symbol: raw.symbol.trim().toUpperCase() };
    stats().checked++;

    let check: Check;
    try {
      check = await this.check(request);
    } catch (error) {
      check = fail(`GUARD_ERROR ${error instanceof Error ? error.message : String(error)}`);
    }

    if (!check.ok) {
      stats().blocked++;
      const entry: GuardRejection = {
        at: Date.now(),
        symbol: request.symbol,
        side: request.side,
        qty: request.qty,
        reason: check.reason,
        broker: this.inner.id,
      };
      const l = log();
      l.push(entry);
      if (l.length > MAX_LOG) l.splice(0, l.length - MAX_LOG);
      console.warn("[GUARD_BLOCKED]", entry);
      return { success: false, error: `GUARD_${check.reason}`, broker: this.inner.id };
    }

    stats().passed++;
    return this.inner.placeOrder(request);
  }

  private async check(request: OrderRequest): Promise<Check> {
    const caps = this.inner.capabilities;

    if (!(request.qty > 0) || !Number.isFinite(request.qty)) return fail("INVALID_QTY");
    if (request.type !== "MARKET") return fail("ORDER_TYPE");

    /* 2. Leverage: spot 1x only */
    if (request.leverage !== undefined && request.leverage !== 1) return fail("LEVERAGE_FORBIDDEN");
    if ((caps.leverage as boolean) !== false) return fail("ADAPTER_REPORTS_LEVERAGE");

    /* Forex research sandbox (simulated only) */
    if (isForexPair(request.symbol)) {
      if (caps.simulated && forexSandboxEnabled()) return pass;
      return fail("NOT_WHITELISTED");
    }

    /* 1. Whitelist */
    const entry = getWhitelistEntry(request.symbol);
    if (!entry) return fail("NOT_WHITELISTED");
    // Disabled entries are reduce-only: selling an existing holding to
    // divest is allowed, buying is not.
    if (!entry.enabled && request.side === "BUY") return fail(entry.disabledReason ?? "WHITELIST_DISABLED");

    /* 3. Asset class */
    if (!caps.assetClasses.includes(entry.assetClass)) return fail(`ASSET_CLASS_${entry.assetClass}`);

    if (!caps.simulated && !this.inner.instrumentStatus?.(entry.symbol).available) {
      return fail("INSTRUMENT_UNRESOLVED");
    }

    /* 4. Session */
    if (!sessionOpenFor(entry, this.inner)) return fail(`SESSION_CLOSED_${entry.session}`);

    if (request.side === "BUY") return this.checkBuy(request, entry);
    return this.checkSell(request);
  }

  /* 5–6. Cash and size */
  private async checkBuy(request: OrderRequest, entry: WhitelistEntry): Promise<Check> {
    const price = Number(request.referencePrice);
    if (!(price > 0)) return fail("REFERENCE_PRICE_REQUIRED");

    const inst = resolveSymbol(entry.symbol);
    const instrumentCurrency = inst?.currency ?? entry.exchange.currency;
    const [account, position] = await Promise.all([
      this.inner.getAccount(),
      this.inner.getPosition(entry.symbol),
    ]);

    const cost = await convert(price * request.qty, instrumentCurrency, account.currency);
    const required = cost * (1 + CASH_BUFFER);

    if (!(account.cashAvailable > 0) || required > account.cashAvailable) {
      return fail(
        `INSUFFICIENT_SETTLED_CASH need=${required.toFixed(2)} have=${account.cashAvailable.toFixed(2)} ${account.currency}`,
      );
    }

    const held = Math.max(0, position?.qty ?? 0);
    if (inst?.maxOpenQuantity && held + request.qty > inst.maxOpenQuantity) {
      return fail(`MAX_OPEN_QUANTITY ${inst.maxOpenQuantity}`);
    }

    return pass;
  }

  /* 7. Anti-short */
  private async checkSell(request: OrderRequest): Promise<Check> {
    const [position, pending] = await Promise.all([
      this.inner.getPosition(request.symbol),
      this.inner.getPendingOrders(),
    ]);

    const longQty = Math.max(0, position?.qtyAvailable ?? 0);
    const pendingSells = pending
      .filter((o) => o.symbol === request.symbol && o.side === "SELL")
      .reduce((sum, o) => sum + Math.max(0, o.qty - o.filledQty), 0);

    const sellable = longQty - pendingSells;

    if (!(sellable > 0)) return fail("NO_LONG_HOLDING");
    if (request.qty > sellable + 1e-9) {
      return fail(`SELL_EXCEEDS_HOLDINGS requested=${request.qty} sellable=${sellable}`);
    }

    return pass;
  }
}
