import { getCached, setCached } from "@/lib/rateLimitCache";

/**
 * Spot quotes, called directly in-process.
 * Previously the engine and API routes fetched these over HTTP from their
 * own server (NEXT_PUBLIC_APP_URL), which added a network hop and returned
 * 401 in production because proxy.ts demands Basic Auth on every request.
 */

export type Quote = {
  symbol: string;
  price: number;
  source: string;
  at: number;
};

export class QuoteUnavailableError extends Error {
  constructor(
    public readonly symbol: string,
    public readonly attempts: string[],
  ) {
    super(`QUOTE_UNAVAILABLE ${symbol}: ${attempts.join("; ")}`);
  }
}

const num = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
};

async function getJson(url: string, timeoutMs = 6_000) {
  const res = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as Record<string, unknown>;
}

async function firstQuote(
  symbol: string,
  cacheKey: string,
  ttlMs: number,
  sources: { name: string; run: () => Promise<number | null> }[],
): Promise<Quote> {
  const cached = getCached<Quote>(cacheKey);
  if (cached) return cached;

  const attempts: string[] = [];

  for (const source of sources) {
    try {
      const price = await source.run();
      if (price) {
        const quote = { symbol, price, source: source.name, at: Date.now() };
        setCached(cacheKey, quote, ttlMs);
        return quote;
      }
      attempts.push(`${source.name}: no price`);
    } catch (error) {
      attempts.push(`${source.name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  console.warn("[QUOTE_UNAVAILABLE]", { symbol, attempts });
  throw new QuoteUnavailableError(symbol, attempts);
}

/* ---------- Crypto (Binance public spot ticker, read-only) ---------- */

export function normaliseCryptoPair(raw: string) {
  const s = raw.toUpperCase().replace("/", "").trim();
  if (s.endsWith("USDT")) return s;
  if (s.endsWith("USD")) return `${s.slice(0, -3)}USDT`;
  if (s.length <= 5) return `${s}USDT`;
  return s;
}

export function getCryptoQuote(raw: string) {
  const pair = normaliseCryptoPair(raw);
  return firstQuote(pair, `crypto_${pair}`, 2_000, [
    {
      name: "binance_spot",
      run: async () => num((await getJson(`https://api.binance.com/api/v3/ticker/price?symbol=${pair}`)).price),
    },
  ]);
}

/* ---------- Forex ---------- */

export function normaliseForexPair(raw: string) {
  const p = raw.toUpperCase().trim();
  if (p.includes("/")) return p;
  if (p.length === 6) return `${p.slice(0, 3)}/${p.slice(3)}`;
  return p;
}

export function getForexQuote(raw: string) {
  const pair = normaliseForexPair(raw);
  const [base, quote] = pair.split("/");

  return firstQuote(pair, `forex_${pair}`, 60_000, [
    {
      name: "frankfurter_spot",
      run: async () => {
        const j = await getJson(`https://api.frankfurter.app/latest?from=${base}&to=${quote}`);
        return num((j.rates as Record<string, unknown> | undefined)?.[quote]);
      },
    },
    {
      name: "twelvedata_spot",
      run: async () => {
        if (!process.env.TWELVE_DATA_API_KEY) throw new Error("no key");
        const j = await getJson(
          `https://api.twelvedata.com/price?symbol=${pair}&apikey=${process.env.TWELVE_DATA_API_KEY}`,
        );
        return num(j.price);
      },
    },
  ]);
}

/* ---------- US stocks ---------- */

export function getStockQuote(raw: string) {
  const symbol = raw.toUpperCase().trim();

  return firstQuote(symbol, `stock_${symbol}`, 2_000, [
    {
      name: "finnhub_spot",
      run: async () => {
        if (!process.env.FINNHUB_API_KEY) throw new Error("no key");
        const j = await getJson(
          `https://finnhub.io/api/v1/quote?symbol=${encodeURIComponent(symbol)}&token=${process.env.FINNHUB_API_KEY}`,
        );
        return num(j.c);
      },
    },
    {
      name: "polygon_spot",
      run: async () => {
        if (!process.env.POLYGON_API_KEY) throw new Error("no key");
        const j = await getJson(
          `https://api.massive.com/v2/last/trade/${encodeURIComponent(symbol)}?apiKey=${process.env.POLYGON_API_KEY}`,
        );
        const results = j.results as { p?: unknown } | undefined;
        return num(results?.p);
      },
    },
  ]);
}

export function getQuote(symbol: string, assetType: "crypto" | "forex" | "stock") {
  switch (assetType) {
    case "crypto":
      return getCryptoQuote(symbol);
    case "forex":
      return getForexQuote(symbol);
    default:
      return getStockQuote(symbol);
  }
}
