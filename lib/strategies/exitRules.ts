/**
 * Stop-loss / take-profit rule shared by the live exit watcher and the
 * backtest. Levels are checked against the bar range net of half the
 * spread; when one bar touches both, the stop wins (conservative).
 */

export type ExitResult = "SL_HIT" | "TP_HIT" | null;

export function checkExit(
  trade: { side: "BUY" | "SELL"; sl: number | string; tp1: number | string | null },
  high: number,
  low: number,
  halfSpread: number,
): ExitResult {
  const sl = Number(trade.sl);
  const tp1 = trade.tp1 === null ? null : Number(trade.tp1);

  if (!Number.isFinite(sl)) return null;
  if (tp1 !== null && !Number.isFinite(tp1)) return null;

  if (trade.side === "BUY") {
    const executableHigh = high - halfSpread;
    const executableLow = low - halfSpread;
    // Conservative rule when both levels occur in one candle.
    if (executableLow <= sl) return "SL_HIT";
    if (tp1 !== null && executableHigh >= tp1) return "TP_HIT";
  } else {
    const executableHigh = high + halfSpread;
    const executableLow = low + halfSpread;
    if (executableHigh >= sl) return "SL_HIT";
    if (tp1 !== null && executableLow <= tp1) return "TP_HIT";
  }

  return null;
}
