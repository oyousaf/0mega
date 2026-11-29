import { getCryptoProvider } from "./crypto";
import { getForexProvider } from "./forex";
import { getUsEquityProvider } from "./usEquities";
import { getWhitelistEntry } from "@/lib/compliance/halaalWhitelist";

export type Timeframe = "1m" | "5m" | "15m";

export function getPriceProvider(symbol: string, timeframe: Timeframe) {
  // Whitelisted US equities: batched Alpaca IEX bars.
  const entry = getWhitelistEntry(symbol);
  if (entry?.region === "US" && entry.assetClass !== "crypto") {
    return getUsEquityProvider(symbol, timeframe);
  }

  if (entry?.assetClass === "crypto") {
    return getCryptoProvider(`${symbol}USDT`, timeframe);
  }

  if (symbol === "BTCUSDT" || symbol === "ETHUSDT") {
    return getCryptoProvider(symbol, timeframe);
  }

  // Forex stays available for price display only; the engine no longer
  // trades it.
  if (["EURUSD", "GBPUSD", "USDJPY", "XAUUSD"].includes(symbol)) {
    return getForexProvider(symbol, timeframe);
  }

  throw new Error(`[PRICE_PROVIDER] No provider configured for symbol: ${symbol}`);
}
