/**
 * FX conversion for cash checks and allocation (ECB reference rates via
 * Frankfurter, cached for an hour). Pence (GBX) is handled as GBP / 100.
 */

const TTL_MS = 60 * 60_000;
const cache = new Map<string, { rate: number; at: number }>();

function normalise(currency: string): { code: string; factor: number } {
  const c = currency.trim().toUpperCase();
  if (c === "GBX" || c === "GBP_PENCE") return { code: "GBP", factor: 0.01 };
  return { code: c, factor: 1 };
}

async function ecbRate(from: string, to: string): Promise<number> {
  if (from === to) return 1;

  const key = `${from}${to}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.rate;

  const res = await fetch(`https://api.frankfurter.app/latest?from=${from}&to=${to}`, {
    cache: "no-store",
    signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) throw new Error(`FX_HTTP_${res.status} ${from}${to}`);

  const json = (await res.json()) as { rates?: Record<string, unknown> };
  const rate = Number(json.rates?.[to]);
  if (!(rate > 0)) throw new Error(`FX_UNAVAILABLE ${from}${to}`);

  cache.set(key, { rate, at: Date.now() });
  return rate;
}

/** Multiply an amount in `from` by this to get `to` */
export async function fxRate(from: string, to: string): Promise<number> {
  const a = normalise(from);
  const b = normalise(to);
  return ((await ecbRate(a.code, b.code)) * a.factor) / b.factor;
}

export async function convert(amount: number, from: string, to: string) {
  return amount * (await fxRate(from, to));
}
