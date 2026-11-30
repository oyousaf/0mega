/**
 * Halaal whitelist
 * -------------------------------------------------
 * The ONLY instruments the execution layer will route to a broker.
 * Anything not listed here (or listed with `enabled: false`) is rejected
 * by the guardrails before it reaches an adapter.
 *
 * Screening: user-supplied AAOIFI screen. Shariah status changes with
 * company financials (debt, cash and non-permissible income ratios), so
 * every entry must be re-screened at least quarterly. `reviewDue` drives a
 * warning on the dashboard; it does not block trading on its own.
 *
 * ISINs identify the security; Trading 212 ticker codes are resolved at
 * runtime from /equity/metadata/instruments (see instrumentResolver.ts),
 * never hard-coded.
 */

import type { SessionId } from "@/lib/market/sessions";

export type Region = "US" | "UK" | "EU" | "GOLD" | "CRYPTO";

export type AssetClass = "equity" | "etf" | "etc" | "crypto";

export type ExchangeMeta = {
  /** ISO 10383 market identifier code */
  mic: string;
  name: string;
  country: string;
  /** Currency the line trades in. LSE equities quote in pence (GBX). */
  currency: string;
};

export type WhitelistEntry = {
  symbol: string;
  name: string;
  isin: string;
  /**
   * Other ISINs that represent the same economic exposure (e.g. an ADR),
   * tried in order if the primary line is not offered by the broker.
   */
  fallbackIsins?: string[];
  region: Region;
  assetClass: AssetClass;
  exchange: ExchangeMeta;
  session: SessionId;
  /** Instrument types accepted from the broker's metadata for this entry */
  brokerTypes: string[];
  /**
   * Percentage of each dividend to give away to charity. When omitted the
   * global OMEGA_PURIFICATION_PCT is used.
   */
  purificationPct?: number;
  enabled: boolean;
  disabledReason?: string;
};

export const SCREENING = {
  standard: "AAOIFI Shari'ah Standard No. 21",
  source: "User-supplied screen; AAOIFI ratios re-checked from filings",
  lastReviewed: "2026-11-30",
  reviewDue: "2027-02-27",
} as const;

/* -------------------------------------------------
   Exchanges
-------------------------------------------------- */

const NASDAQ: ExchangeMeta = { mic: "XNAS", name: "Nasdaq", country: "US", currency: "USD" };
const NYSE: ExchangeMeta = { mic: "XNYS", name: "New York Stock Exchange", country: "US", currency: "USD" };
const LSE_GBX: ExchangeMeta = { mic: "XLON", name: "London Stock Exchange", country: "GB", currency: "GBX" };
const LSE_USD: ExchangeMeta = { mic: "XLON", name: "London Stock Exchange", country: "GB", currency: "USD" };
const AMS: ExchangeMeta = { mic: "XAMS", name: "Euronext Amsterdam", country: "NL", currency: "EUR" };
const PAR: ExchangeMeta = { mic: "XPAR", name: "Euronext Paris", country: "FR", currency: "EUR" };
const XETRA: ExchangeMeta = { mic: "XETR", name: "Xetra", country: "DE", currency: "EUR" };
const SIX: ExchangeMeta = { mic: "XSWX", name: "SIX Swiss Exchange", country: "CH", currency: "CHF" };
const CPH: ExchangeMeta = { mic: "XCSE", name: "Nasdaq Copenhagen", country: "DK", currency: "DKK" };
const SPOT_CRYPTO: ExchangeMeta = { mic: "SPOT", name: "Binance spot (USDT)", country: "—", currency: "USD" };

export function cryptoEnabled() {
  return process.env.OMEGA_CRYPTO_ENABLED?.trim().toLowerCase() === "true";
}

const EQ = ["STOCK"];
const FUND = ["ETF"];

function us(symbol: string, name: string, isin: string, exchange: ExchangeMeta, opts: Partial<WhitelistEntry> = {}): WhitelistEntry {
  return { symbol, name, isin, region: "US", assetClass: "equity", exchange, session: "US", brokerTypes: EQ, enabled: true, ...opts };
}

function uk(symbol: string, name: string, isin: string, opts: Partial<WhitelistEntry> = {}): WhitelistEntry {
  return { symbol, name, isin, region: "UK", assetClass: "equity", exchange: LSE_GBX, session: "UK", brokerTypes: EQ, enabled: true, ...opts };
}

function eu(symbol: string, name: string, isin: string, exchange: ExchangeMeta, opts: Partial<WhitelistEntry> = {}): WhitelistEntry {
  return { symbol, name, isin, region: "EU", assetClass: "equity", exchange, session: "EU", brokerTypes: EQ, enabled: true, ...opts };
}

/* -------------------------------------------------
   Whitelist
-------------------------------------------------- */

export const HALAAL_WHITELIST: readonly WhitelistEntry[] = [
  /* ---------- United States ---------- */
  us("NVDA", "NVIDIA", "US67066G1040", NASDAQ),
  us("MSFT", "Microsoft", "US5949181045", NASDAQ),
  us("AAPL", "Apple", "US0378331005", NASDAQ),
  us("GOOGL", "Alphabet (Class A)", "US02079K3059", NASDAQ),
  us("META", "Meta Platforms", "US30303M1027", NASDAQ),
  us("AVGO", "Broadcom", "US11135F1012", NASDAQ),
  us("AMD", "Advanced Micro Devices", "US0079031078", NASDAQ),
  us("TSM", "Taiwan Semiconductor (ADR)", "US8740391003", NYSE),
  us("QCOM", "Qualcomm", "US7475251036", NASDAQ),
  us("TXN", "Texas Instruments", "US8825081040", NASDAQ),
  us("ADI", "Analog Devices", "US0326541051", NASDAQ),
  us("MU", "Micron Technology", "US5951121038", NASDAQ),
  // Credit Karma earns referral fees on loans and credit cards.
  us("INTU", "Intuit", "US4612021034", NASDAQ, { enabled: false, disabledReason: "BUSINESS_ACTIVITY" }),
  us("ADBE", "Adobe", "US00724F1012", NASDAQ),
  us("CRM", "Salesforce", "US79466L3024", NYSE),
  // Interest-bearing debt was 37.5% of market cap on 30 Nov 2026 (limit 30%).
  // Sell-only until a re-screen passes.
  us("ORCL", "Oracle", "US68389X1054", NYSE, { enabled: false, disabledReason: "AAOIFI_DEBT_RATIO" }),
  us("NOW", "ServiceNow", "US81762P1021", NYSE),
  us("CSCO", "Cisco Systems", "US17275R1023", NASDAQ),
  us("ANET", "Arista Networks", "US0404132054", NYSE),
  us("TSLA", "Tesla", "US88160R1014", NASDAQ),
  us("LLY", "Eli Lilly", "US5324571083", NYSE),
  us("JNJ", "Johnson & Johnson", "US4781601046", NYSE),
  us("ABBV", "AbbVie", "US00287Y1091", NYSE),
  us("TMO", "Thermo Fisher Scientific", "US8835561023", NYSE),
  us("ISRG", "Intuitive Surgical", "US46120E6023", NASDAQ),
  us("DHR", "Danaher", "US2358511028", NYSE),
  us("MDT", "Medtronic", "IE00BTN1Y115", NYSE),
  // Interest income was 5.0% of revenue on 30 Nov 2026 (limit 5%).
  us("REGN", "Regeneron Pharmaceuticals", "US75886F1075", NASDAQ, { enabled: false, disabledReason: "AAOIFI_INTEREST_RATIO" }),
  // Card networks that carry interest-bearing credit.
  us("V", "Visa", "US92826C8394", NYSE, { enabled: false, disabledReason: "BUSINESS_ACTIVITY" }),
  us("MA", "Mastercard", "US57636Q1040", NYSE, { enabled: false, disabledReason: "BUSINESS_ACTIVITY" }),
  us("HD", "Home Depot", "US4370761029", NYSE),
  us("PG", "Procter & Gamble", "US7427181091", NYSE),
  // Sells alcohol, tobacco and pork.
  us("COST", "Costco", "US22160K1051", NASDAQ, { enabled: false, disabledReason: "BUSINESS_ACTIVITY" }),
  us("NKE", "Nike", "US6541061031", NYSE),
  // Cat Financial lends to customers at interest.
  us("CAT", "Caterpillar", "US1491231015", NYSE, { enabled: false, disabledReason: "BUSINESS_ACTIVITY" }),
  us("UNP", "Union Pacific", "US9078181081", NYSE),
  us("LIN", "Linde", "IE000S9YS762", NASDAQ),

  /* ---------- United Kingdom (LSE) ---------- */
  uk("AZN", "AstraZeneca", "GB0009895292"),
  uk("GSK", "GSK", "GB00BN7SWP63"),
  uk("HLN", "Haleon", "GB00BMX86B70"),
  uk("REL", "RELX", "GB00B2B0DG97"),
  // Credit scoring for lenders.
  uk("EXPN", "Experian", "GB00B19NLV48", { enabled: false, disabledReason: "BUSINESS_ACTIVITY" }),
  uk("ANTO", "Antofagasta", "GB0000456144"),
  uk("RIO", "Rio Tinto", "GB0007188757"),
  uk("SGE", "Sage Group", "GB00B8C3BL03"),
  uk("ISUS", "iShares MSCI USA Islamic UCITS ETF", "IE00B296QM64", {
    assetClass: "etf",
    exchange: LSE_USD,
    brokerTypes: FUND,
  }),
  uk("ISWD", "iShares MSCI World Islamic UCITS ETF", "IE00B27YCN58", {
    assetClass: "etf",
    exchange: LSE_USD,
    brokerTypes: FUND,
  }),

  /* ---------- Europe ---------- */
  eu("ASML", "ASML Holding", "NL0010273215", AMS),
  eu("NVO", "Novo Nordisk (B)", "DK0062498333", CPH, {
    fallbackIsins: ["US6701002056"],
  }),
  eu("SAP", "SAP", "DE0007164600", XETRA),
  // Siemens Financial Services lends at interest.
  eu("SIE", "Siemens", "DE0007236101", XETRA, { enabled: false, disabledReason: "BUSINESS_ACTIVITY" }),
  eu("IFX", "Infineon Technologies", "DE0006231004", XETRA),
  eu("SU", "Schneider Electric", "FR0000121972", PAR),
  eu("OR", "L'Oréal", "FR0000120321", PAR),
  eu("RMS", "Hermès International", "FR0000052292", PAR),
  eu("SAN", "Sanofi", "FR0000120578", PAR),
  eu("AI", "Air Liquide", "FR0000120073", PAR),
  eu("NOVN", "Novartis", "CH0012005267", SIX),
  eu("ROG", "Roche Holding", "CH0012032048", SIX),
  eu("ABBN", "ABB", "CH0012221716", SIX),

  /* ---------- Physically backed gold (instead of XAUUSD CFDs) ---------- */
  // SGLN and IGLN are the GBX and USD lines of the same iShares ETC,
  // so the resolver separates them by trading currency.
  {
    symbol: "SGLN",
    name: "iShares Physical Gold ETC (GBP)",
    isin: "IE00B4ND3602",
    region: "GOLD",
    assetClass: "etc",
    exchange: LSE_GBX,
    session: "UK",
    brokerTypes: FUND,
    purificationPct: 0,
    enabled: true,
  },
  {
    symbol: "IGLN",
    name: "iShares Physical Gold ETC (USD)",
    isin: "IE00B4ND3602",
    region: "GOLD",
    assetClass: "etc",
    exchange: LSE_USD,
    session: "UK",
    brokerTypes: FUND,
    purificationPct: 0,
    enabled: true,
  },

  /* ---------- Spot crypto ---------- */
  // Spot coins via Binance (lib/execution/adapters/binance). Scholarly
  // opinion on crypto is divided and AAOIFI has no standard for it, so
  // these stay off until OMEGA_CRYPTO_ENABLED=true records that a ruling
  // was obtained.
  ...(["BTC", "ETH", "SOL", "ADA", "XRP"] as const).map(
    (symbol): WhitelistEntry => ({
      symbol,
      name: `${symbol} spot`,
      isin: "",
      region: "CRYPTO",
      assetClass: "crypto",
      exchange: SPOT_CRYPTO,
      session: "CRYPTO",
      brokerTypes: [],
      purificationPct: 0,
      enabled: cryptoEnabled(),
      disabledReason: cryptoEnabled() ? undefined : "AWAITING_SHARIAH_RULING",
    }),
  ),
];

/* -------------------------------------------------
   Lookups
-------------------------------------------------- */

const BY_SYMBOL = new Map(HALAAL_WHITELIST.map((e) => [e.symbol, e]));

export function getWhitelistEntry(symbol: string): WhitelistEntry | null {
  return BY_SYMBOL.get(symbol.trim().toUpperCase()) ?? null;
}

export function enabledWhitelist(): WhitelistEntry[] {
  return HALAAL_WHITELIST.filter((e) => e.enabled);
}

export function whitelistByIsin(isin: string): WhitelistEntry[] {
  return HALAAL_WHITELIST.filter(
    (e) => e.isin === isin || e.fallbackIsins?.includes(isin),
  );
}

export const REGIONS: readonly Region[] = ["US", "UK", "EU", "GOLD", "CRYPTO"];
