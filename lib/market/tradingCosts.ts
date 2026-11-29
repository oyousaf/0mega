import type { SymbolConfig } from "@/lib/trading/config/symbolConfig";

/**
 * Trading costs in basis points of notional, per side.
 *
 * - US equities through Trading 212 from a GBP account: 0.15% currency
 *   conversion on each buy and each sell (no commission).
 * - Spot crypto on Binance: 0.10% taker fee per fill.
 *
 * The spread is modelled separately (executionCosts.ts) and paid through
 * the entry price, so it isn't counted again here.
 */

const envBps = (name: string, fallback: number) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};

export function feeBpsPerSide(config: Pick<SymbolConfig, "market">) {
  return config.market === "crypto"
    ? envBps("OMEGA_CRYPTO_FEE_BPS", 10)
    : envBps("OMEGA_EQUITY_FEE_BPS", 15);
}

/** Fees for a full round trip plus the modelled spread, in bps */
export function roundTripCostBps(config: Pick<SymbolConfig, "market">, spreadBps: number) {
  return 2 * feeBpsPerSide(config) + spreadBps;
}

/**
 * Minimum stop distance as a multiple of round-trip cost. At 3×, costs
 * take at most a third of a losing trade's risk; tighter stops leave a
 * setup that fees alone can turn negative.
 */
export function minStopCostMultiple() {
  return envBps("OMEGA_MIN_STOP_COST_MULTIPLE", 3);
}

/** Fees charged on one fill, in the instrument's currency */
export function feeOnFill(config: Pick<SymbolConfig, "market">, notional: number) {
  return (Math.abs(notional) * feeBpsPerSide(config)) / 10_000;
}
