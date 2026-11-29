import { createHmac } from "node:crypto";

/**
 * Binance spot REST client (HMAC-signed).
 *
 * Testnet (https://testnet.binance.vision) unless BOTH
 * BINANCE_TESTNET=false and OMEGA_LIVE_TRADING=true, the same two-key rule
 * the Trading 212 client uses. Spot endpoints only: this client has no
 * margin, futures or lending calls, so it cannot open a leveraged position.
 */

export type BinanceEnv = "testnet" | "live";

export function binanceEnv(): BinanceEnv {
  const wantsLive = process.env.BINANCE_TESTNET?.trim().toLowerCase() === "false";
  const confirmed = process.env.OMEGA_LIVE_TRADING?.trim().toLowerCase() === "true";
  return wantsLive && confirmed ? "live" : "testnet";
}

function credentials() {
  const live = binanceEnv() === "live";
  const key = (live ? process.env.BINANCE_LIVE_API_KEY : process.env.BINANCE_TESTNET_API_KEY)?.trim();
  const secret = (live ? process.env.BINANCE_LIVE_API_SECRET : process.env.BINANCE_TESTNET_API_SECRET)?.trim();
  return key && secret ? { key, secret } : null;
}

export function binanceConfigured() {
  return credentials() !== null;
}

const BASE: Record<BinanceEnv, string> = {
  testnet: "https://testnet.binance.vision",
  live: "https://api.binance.com",
};

export class BinanceError extends Error {
  constructor(
    readonly status: number,
    readonly code: number | null,
    message: string,
  ) {
    super(message);
  }
}

type State = { offsetMs: number; offsetAt: number; usedWeight: number | null; weightAt: number };

declare global {
  var __OMEGA_BINANCE__: State | undefined;
}

function state(): State {
  globalThis.__OMEGA_BINANCE__ ??= { offsetMs: 0, offsetAt: 0, usedWeight: null, weightAt: 0 };
  return globalThis.__OMEGA_BINANCE__;
}

/** Server-minus-local clock offset, refreshed every 10 min (signed calls need it) */
async function clockOffset() {
  const s = state();
  if (Date.now() - s.offsetAt < 600_000) return s.offsetMs;
  const before = Date.now();
  const res = await fetch(`${BASE[binanceEnv()]}/api/v3/time`, { signal: AbortSignal.timeout(5_000) });
  const { serverTime } = (await res.json()) as { serverTime: number };
  s.offsetMs = serverTime - Math.round((before + Date.now()) / 2);
  s.offsetAt = Date.now();
  return s.offsetMs;
}

export function binanceWeight() {
  const s = state();
  return { usedWeight1m: s.usedWeight, at: s.weightAt || null, limit1m: 6000 };
}

export async function binanceRequest<T>(
  method: "GET" | "POST" | "DELETE",
  path: string,
  params: Record<string, string | number | boolean | undefined> = {},
  signed = true,
): Promise<T> {
  const query = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined) query.set(k, String(v));

  const headers: Record<string, string> = { Accept: "application/json" };
  if (signed) {
    const creds = credentials();
    if (!creds) throw new BinanceError(0, null, "BINANCE_NOT_CONFIGURED");
    query.set("recvWindow", "10000");
    query.set("timestamp", String(Date.now() + (await clockOffset())));
    query.set("signature", createHmac("sha256", creds.secret).update(query.toString()).digest("hex"));
    headers["X-MBX-APIKEY"] = creds.key;
  }

  const res = await fetch(`${BASE[binanceEnv()]}${path}?${query}`, {
    method,
    headers,
    signal: AbortSignal.timeout(10_000),
  });

  const weight = Number(res.headers.get("x-mbx-used-weight-1m"));
  if (Number.isFinite(weight)) {
    state().usedWeight = weight;
    state().weightAt = Date.now();
  }

  const text = await res.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }

  if (!res.ok) {
    const err = body as { code?: number; msg?: string } | null;
    // -1021: timestamp outside recvWindow; resync the clock next call.
    if (err?.code === -1021) state().offsetAt = 0;
    throw new BinanceError(res.status, err?.code ?? null, `BINANCE_${res.status} ${err?.msg ?? text.slice(0, 120)}`);
  }

  return body as T;
}

/* ---------- Response shapes (fields used here only) ---------- */

export type BinanceBalance = { asset: string; free: string; locked: string };
export type BinanceAccount = { canTrade: boolean; balances: BinanceBalance[] };

export type BinanceFill = { price: string; qty: string; commission: string; commissionAsset: string };
export type BinanceOrder = {
  symbol: string;
  orderId: number;
  clientOrderId: string;
  side: "BUY" | "SELL";
  type: string;
  status: string;
  origQty: string;
  executedQty: string;
  cummulativeQuoteQty: string;
  fills?: BinanceFill[];
};

export type BinanceSymbolInfo = {
  symbol: string;
  status: string;
  baseAsset: string;
  quoteAsset: string;
  filters: { filterType: string; stepSize?: string; minQty?: string; minNotional?: string }[];
};
