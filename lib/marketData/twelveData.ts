/**
 * Twelve Data credit budget
 * -------------------------------------------------
 * The free plan allows 8 credits per minute shared by everything using the
 * key. The engine's candle fetches get priority; analytics only spend what
 * is left after ENGINE_RESERVE, so a dashboard warming its history cache can
 * never starve the trading loop.
 */

const PER_MINUTE = Math.max(1, Number(process.env.TWELVE_DATA_CREDITS_PER_MIN ?? 8));
const ENGINE_RESERVE = Math.min(PER_MINUTE - 1, 3);

type Priority = "engine" | "analytics";

const spent: number[] = [];

function prune(now: number) {
  while (spent.length && now - spent[0] >= 60_000) spent.shift();
}

export function tryAcquireTwelveData(priority: Priority, now = Date.now()) {
  prune(now);
  const cap = priority === "engine" ? PER_MINUTE : PER_MINUTE - ENGINE_RESERVE;
  if (spent.length >= cap) return false;
  spent.push(now);
  return true;
}

export function twelveDataUsage(now = Date.now()) {
  prune(now);
  return { used: spent.length, limit: PER_MINUTE, engineReserve: ENGINE_RESERVE };
}
