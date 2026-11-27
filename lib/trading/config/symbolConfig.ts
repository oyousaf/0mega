import type { SessionId } from "@/lib/market/sessions";

/**
 * Instruments the strategy engine trades. Halal spot only: every symbol
 * here must be an enabled entry in the halal whitelist, traded long-only
 * with no leverage. Forex and spot-gold CFDs were removed in November 2026
 * (leveraged, swap-bearing and not settled hand to hand, so they fail
 * AAOIFI Shari'ah Standard No. 1).
 *
 * Price-distance settings are in basis points of the current price
 * (1 bp = 0.01%), so one config shape works for a $40 or a $900 share.
 */

export type Timeframe = "1m" | "5m" | "15m";

export type SymbolConfig = {
  symbol: string;
  market: "equity";
  session: SessionId;
  timeframe: Timeframe;

  rrTarget: number;
  emaPeriod: number;

  maxSpreadBps: number;
  baseSpreadBps: number;

  volWindow: number;
  minVolPct: number;

  regimeWindow: number;
  regimeMinPct: number;

  rangeWindow: number;
  minRangePct: number;

  activationWindow: number;
  minActivationRangeBps: number;

  newsLookback: number;
  newsSpikeBps: number;

  /** No new entries this many minutes after the open or before the close */
  skipOpenMinutes: number;
  skipCloseMinutes: number;

  /** Largest single position as a share of account equity (no leverage) */
  maxPositionPct: number;
};

/** Defaults for liquid US large caps on 5-minute bars */
function usLargeCap(symbol: string, overrides: Partial<SymbolConfig> = {}): SymbolConfig {
  return {
    symbol,
    market: "equity",
    session: "US",
    timeframe: "5m",

    rrTarget: 1.5,
    emaPeriod: 200,

    maxSpreadBps: 8,
    baseSpreadBps: 2,

    volWindow: 20,
    minVolPct: 0.0006,

    regimeWindow: 78,
    regimeMinPct: 0.0007,

    rangeWindow: 12,
    minRangePct: 0.003,

    activationWindow: 24,
    minActivationRangeBps: 40,

    newsLookback: 3,
    newsSpikeBps: 250,

    skipOpenMinutes: 15,
    skipCloseMinutes: 15,

    maxPositionPct: 0.2,
    ...overrides,
  };
}

const UNIVERSE = [
  "NVDA",
  "AAPL",
  "GOOGL",
  "META",
  "AVGO",
  "AMD",
  "TSM",
  "ORCL",
  "CRM",
  "ADBE",
  "LLY",
  "V",
  "MA",
  "COST",
  "HD",
] as const;

export const SYMBOL_CONFIG: Record<string, SymbolConfig> = Object.fromEntries(
  UNIVERSE.map((symbol) => [symbol, usLargeCap(symbol)]),
);

/** `OMEGA_SYMBOLS=NVDA,AAPL` narrows the universe; unknown symbols are ignored */
export const ACTIVE_SYMBOLS: string[] = (() => {
  const fromEnv = process.env.OMEGA_SYMBOLS?.split(",")
    .map((s) => s.trim().toUpperCase())
    .filter((s) => s in SYMBOL_CONFIG);
  return fromEnv?.length ? fromEnv : [...UNIVERSE];
})();

export function getSymbolConfig(symbol: string): SymbolConfig | null {
  return SYMBOL_CONFIG[symbol] ?? null;
}

export function bpsOf(distance: number, price: number) {
  return price > 0 ? (distance / price) * 10_000 : 0;
}
