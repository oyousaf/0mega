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
import { HALAAL_WHITELIST, getWhitelistEntry } from "@/lib/compliance/halaalWhitelist";
import {
  binanceEnv,
  binanceRequest,
  BinanceError,
  type BinanceAccount,
  type BinanceOrder,
  type BinanceSymbolInfo,
} from "./client";

/**
 * BinanceSpotAdapter
 * -------------------------------------------------
 * Spot crypto through Binance's spot API: buys coins with USDT and sells
 * only coins actually held. No margin, futures or lending endpoints are
 * used, so leverage and shorting are impossible at the API level as well
 * as in the guardrails.
 *
 * Whitelist symbol BTC trades as BTCUSDT. USDT is reported as USD for
 * cash checks and P&L (a stablecoin, close to but not exactly 1:1).
 * Only whitelisted coins count as positions; the testnet seeds the
 * account with assorted other balances that are ignored.
 */

const QUOTE = "USDT";
const EXCHANGE_INFO_TTL_MS = 6 * 3_600_000;

export const binancePair = (symbol: string) => `${symbol.toUpperCase()}${QUOTE}`;

type PairRules = { status: string; stepSize: number; minQty: number; minNotional: number };

declare global {
  var __OMEGA_BINANCE_INFO__: { at: number; pairs: Map<string, PairRules> } | undefined;
}

function cryptoSymbols() {
  return HALAAL_WHITELIST.filter((e) => e.assetClass === "crypto").map((e) => e.symbol);
}

async function loadExchangeInfo() {
  const cached = globalThis.__OMEGA_BINANCE_INFO__;
  if (cached && Date.now() - cached.at < EXCHANGE_INFO_TTL_MS) return cached.pairs;

  const symbols = JSON.stringify(cryptoSymbols().map(binancePair));
  const info = await binanceRequest<{ symbols: BinanceSymbolInfo[] }>(
    "GET",
    "/api/v3/exchangeInfo",
    { symbols },
    false,
  );

  const pairs = new Map<string, PairRules>();
  for (const s of info.symbols) {
    const lot = s.filters.find((f) => f.filterType === "LOT_SIZE");
    const notional = s.filters.find((f) => f.filterType === "NOTIONAL" || f.filterType === "MIN_NOTIONAL");
    pairs.set(s.symbol, {
      status: s.status,
      stepSize: Number(lot?.stepSize) || 0,
      minQty: Number(lot?.minQty) || 0,
      minNotional: Number(notional?.minNotional) || 0,
    });
  }
  globalThis.__OMEGA_BINANCE_INFO__ = { at: Date.now(), pairs };
  return pairs;
}

/** Floor to the pair's step size, avoiding float residue (0.1 + 0.2 …) */
function floorToStep(qty: number, step: number) {
  if (!(step > 0)) return qty;
  const decimals = Math.max(0, Math.round(-Math.log10(step)));
  const floored = Math.floor(qty / step + 1e-9) * step;
  return Number(floored.toFixed(decimals));
}

async function lastPrices(pairs: string[]): Promise<Map<string, number>> {
  if (!pairs.length) return new Map();
  const rows = await binanceRequest<{ symbol: string; price: string }[]>(
    "GET",
    "/api/v3/ticker/price",
    { symbols: JSON.stringify(pairs) },
    false,
  );
  return new Map(rows.map((r) => [r.symbol, Number(r.price)]));
}

export class BinanceSpotAdapter implements ExecutionAdapter {
  readonly id = `binance-${binanceEnv()}`;

  readonly capabilities: AdapterCapabilities = {
    leverage: false,
    shortSelling: false,
    fractional: true,
    assetClasses: ["crypto"],
    simulated: false,
  };

  instrumentStatus(symbol: string): InstrumentStatus {
    const rules = globalThis.__OMEGA_BINANCE_INFO__?.pairs.get(binancePair(symbol));
    // Exchange info loads lazily; before it has, let the order path decide.
    if (!rules) return { available: getWhitelistEntry(symbol)?.assetClass === "crypto", sessionOpen: true };
    return { available: rules.status === "TRADING", sessionOpen: rules.status === "TRADING" };
  }

  private async holdings() {
    const account = await binanceRequest<BinanceAccount>("GET", "/api/v3/account", {
      omitZeroBalances: true,
    });
    const balances = new Map(
      account.balances.map((b) => [b.asset, { free: Number(b.free) || 0, locked: Number(b.locked) || 0 }]),
    );
    return { balances, canTrade: account.canTrade };
  }

  async getAccount(): Promise<AccountSnapshot> {
    const [{ balances }] = await Promise.all([this.holdings(), loadExchangeInfo()]);
    const positions = await this.getPositions(balances);
    const cash = balances.get(QUOTE) ?? { free: 0, locked: 0 };
    const invested = positions.reduce((sum, p) => sum + p.marketValue, 0);

    return {
      currency: "USD",
      cashAvailable: cash.free,
      cashReserved: cash.locked,
      totalValue: cash.free + cash.locked + invested,
      investedValue: invested,
      unrealisedPl: 0, // Binance spot keeps no cost basis
    };
  }

  async getPositions(
    known?: Map<string, { free: number; locked: number }>,
  ): Promise<BrokerPosition[]> {
    const balances = known ?? (await this.holdings()).balances;
    const held = cryptoSymbols().filter((s) => {
      const b = balances.get(s);
      return b && b.free + b.locked > 0;
    });
    const prices = await lastPrices(held.map(binancePair));

    return held.map((symbol) => {
      const b = balances.get(symbol)!;
      const price = prices.get(binancePair(symbol)) ?? 0;
      const qty = b.free + b.locked;
      return {
        symbol,
        brokerTicker: binancePair(symbol),
        qty,
        qtyAvailable: b.free,
        avgPrice: 0,
        currentPrice: price,
        instrumentCurrency: "USD",
        marketValue: qty * price,
        unrealisedPl: 0,
      };
    });
  }

  async getPosition(symbol: string): Promise<BrokerPosition | null> {
    const positions = await this.getPositions();
    return positions.find((p) => p.symbol === symbol.toUpperCase()) ?? null;
  }

  async getPendingOrders(): Promise<BrokerOrder[]> {
    const pairs = new Set(cryptoSymbols().map(binancePair));
    const open = await binanceRequest<BinanceOrder[]>("GET", "/api/v3/openOrders");
    return open
      .filter((o) => pairs.has(o.symbol))
      .map((o) => ({
        id: `${o.symbol}:${o.orderId}`,
        symbol: o.symbol.slice(0, -QUOTE.length),
        brokerTicker: o.symbol,
        side: o.side,
        qty: Number(o.origQty) || 0,
        filledQty: Number(o.executedQty) || 0,
        status: o.status,
      }));
  }

  async placeOrder(request: OrderRequest): Promise<ExecutionResult> {
    const fail = (error: string): ExecutionResult => ({ success: false, error, broker: this.id });
    const pair = binancePair(request.symbol);

    try {
      const rules = (await loadExchangeInfo()).get(pair);
      if (!rules || rules.status !== "TRADING") return fail(`PAIR_NOT_TRADING ${pair}`);

      let qty = floorToStep(request.qty, rules.stepSize);

      // Defence in depth: re-check the sellable balance inside the
      // guardrails' lock, right before sending.
      if (request.side === "SELL") {
        const { balances } = await this.holdings();
        const free = balances.get(request.symbol.toUpperCase())?.free ?? 0;
        qty = Math.min(qty, floorToStep(free, rules.stepSize));
        if (!(qty > 0)) return fail("NO_LONG_HOLDING");
      }

      if (qty < rules.minQty || !(qty > 0)) return fail(`BELOW_MIN_QTY ${qty} < ${rules.minQty}`);
      const ref = Number(request.referencePrice);
      if (ref > 0 && qty * ref < rules.minNotional) {
        return fail(`BELOW_MIN_NOTIONAL ${(qty * ref).toFixed(2)} < ${rules.minNotional}`);
      }

      const clientOrderId = `omega-${(request.clientTag ?? "order").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 16)}-${Date.now().toString(36)}`;

      const order = await binanceRequest<BinanceOrder>("POST", "/api/v3/order", {
        symbol: pair,
        side: request.side,
        type: "MARKET",
        quantity: qty,
        newClientOrderId: clientOrderId,
        newOrderRespType: "FULL",
      });

      const filled = Number(order.executedQty) || 0;
      const quote = Number(order.cummulativeQuoteQty) || 0;
      if (!(filled > 0) || order.status === "EXPIRED" || order.status === "REJECTED") {
        return fail(`ORDER_${order.status} ${pair}`);
      }

      // Commission paid in the bought coin reduces what we actually hold.
      const commissionInBase = (order.fills ?? [])
        .filter((f) => f.commissionAsset === request.symbol.toUpperCase())
        .reduce((sum, f) => sum + (Number(f.commission) || 0), 0);
      const netQty = request.side === "BUY" ? filled - commissionInBase : filled;

      return {
        success: true,
        orderId: `${pair}:${order.orderId}`,
        price: quote / filled,
        qty: floorToStep(netQty, rules.stepSize),
        broker: this.id,
      };
    } catch (error) {
      return fail(error instanceof BinanceError ? error.message : `BINANCE_ERROR ${String(error)}`);
    }
  }

  async cancelOrder(orderId: string): Promise<boolean> {
    const [pair, id] = orderId.split(":");
    if (!pair || !id) return false;
    try {
      await binanceRequest("DELETE", "/api/v3/order", { symbol: pair, orderId: id });
      return true;
    } catch {
      return false;
    }
  }
}
