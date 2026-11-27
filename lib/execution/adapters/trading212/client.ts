import { bucketKey, scheduleRequest } from "./rateLimiter";

/**
 * Trading 212 HTTP client
 * -------------------------------------------------
 * Paper Trading (demo) by default. Live needs BOTH T212_ENV=live and
 * OMEGA_LIVE_TRADING=true, so a stray env var can't move real money.
 */

const BASE_URLS = {
  demo: "https://demo.trading212.com/api/v0",
  live: "https://live.trading212.com/api/v0",
} as const;

export type T212Env = keyof typeof BASE_URLS;

export class T212Error extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly body: string,
  ) {
    super(message);
  }
}

export function t212Env(): T212Env {
  const wantsLive = process.env.T212_ENV?.trim().toLowerCase() === "live";
  const confirmed = process.env.OMEGA_LIVE_TRADING?.trim().toLowerCase() === "true";

  if (wantsLive && !confirmed) {
    console.warn("[T212] T212_ENV=live ignored: OMEGA_LIVE_TRADING is not true");
  }

  return wantsLive && confirmed ? "live" : "demo";
}

export function t212Configured() {
  return Boolean(process.env.T212_API_KEY?.trim() && process.env.T212_API_SECRET?.trim());
}

function authHeader() {
  const key = process.env.T212_API_KEY?.trim();
  const secret = process.env.T212_API_SECRET?.trim();
  if (!key || !secret) throw new Error("T212_NOT_CONFIGURED");
  return `Basic ${Buffer.from(`${key}:${secret}`).toString("base64")}`;
}

type RequestOptions = {
  method?: "GET" | "POST" | "DELETE";
  body?: unknown;
  timeoutMs?: number;
};

export async function t212Request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const method = options.method ?? "GET";
  const url = `${BASE_URLS[t212Env()]}${path}`;
  const key = bucketKey(method, path);

  const res = await scheduleRequest(key, () =>
    fetch(url, {
      method,
      cache: "no-store",
      signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
      headers: {
        Authorization: authHeader(),
        Accept: "application/json",
        ...(options.body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    }),
  );

  const text = await res.text();

  if (!res.ok) {
    throw new T212Error(`T212_HTTP_${res.status} ${key}`, res.status, text.slice(0, 500));
  }

  if (!text) return undefined as T;

  try {
    return JSON.parse(text) as T;
  } catch {
    throw new T212Error(`T212_INVALID_JSON ${key}`, res.status, text.slice(0, 200));
  }
}

/* -------------------------------------------------
   Response shapes (docs.trading212.com/api)
-------------------------------------------------- */

export type T212Instrument = {
  ticker: string;
  isin: string;
  currencyCode: string;
  type: string;
  workingScheduleId: number;
  name: string;
  shortName: string;
  maxOpenQuantity?: number;
  extendedHours?: boolean;
  addedOn?: string;
};

export type T212TimeEvent = { date: string; type: string };

export type T212Exchange = {
  id: number;
  name: string;
  workingSchedules: { id: number; timeEvents: T212TimeEvent[] }[];
};

export type T212AccountSummary = {
  id: number;
  currency: string;
  totalValue: number;
  cash: { availableToTrade: number; inPies: number; reservedForOrders: number };
  investments: {
    currentValue: number;
    totalCost: number;
    realizedProfitLoss: number;
    unrealizedProfitLoss: number;
  };
};

export type T212Position = {
  averagePricePaid: number;
  createdAt: string;
  currentPrice: number;
  instrument: { ticker: string; name: string; isin: string; currency: string };
  quantity: number;
  quantityAvailableForTrading: number;
  quantityInPies: number;
  walletImpact: {
    currency: string;
    currentValue: number;
    totalCost: number;
    unrealizedProfitLoss: number;
    fxImpact: number | null;
  };
};

export type T212Order = {
  id: number;
  ticker: string;
  type: string;
  side?: "BUY" | "SELL";
  status: string;
  quantity: number;
  filledQuantity?: number;
  filledValue?: number;
  value?: number;
  limitPrice?: number;
  currency?: string;
  createdAt?: string;
};

export type T212Dividend = {
  ticker: string;
  reference: string;
  quantity: number;
  amount: number;
  amountInEuro?: number;
  currency?: string;
  grossAmountPerShare: number;
  tickerCurrency?: string;
  paidOn: string;
  type: string;
  instrument?: { currency: string; isin: string; name: string; ticker: string };
};

export type T212Page<T> = { items: T[]; nextPagePath: string | null };
