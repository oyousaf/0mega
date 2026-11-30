/**
 * Trading 212 rate-limit queue
 * -------------------------------------------------
 * Limits are per account and per endpoint. Each endpoint gets its own
 * serial queue, seeded with the documented limit and then driven by the
 * live headers:
 *
 *   x-ratelimit-limit / -period / -remaining / -reset / -used
 *
 * When `remaining` hits 0 the queue waits until `reset` instead of firing a
 * request that would 429. A 429 that slips through (another client on the
 * same account) parks the bucket until reset and the request is retried.
 */

type BucketSeed = { limit: number; periodSec: number };

/** Documented limits (docs.trading212.com/api), used until headers arrive */
const SEEDS: Record<string, BucketSeed> = {
  "GET /equity/account/summary": { limit: 1, periodSec: 5 },
  "GET /equity/metadata/exchanges": { limit: 1, periodSec: 30 },
  "GET /equity/metadata/instruments": { limit: 1, periodSec: 50 },
  "GET /equity/positions": { limit: 1, periodSec: 1 },
  "POST /equity/orders/market": { limit: 50, periodSec: 60 },
  "POST /equity/orders/limit": { limit: 1, periodSec: 2 },
  "GET /equity/orders": { limit: 1, periodSec: 5 },
  "GET /equity/orders/{id}": { limit: 1, periodSec: 1 },
  "DELETE /equity/orders/{id}": { limit: 50, periodSec: 60 },
  "GET /equity/history/dividends": { limit: 20, periodSec: 60 },
};

const DEFAULT_SEED: BucketSeed = { limit: 1, periodSec: 1 };

type Bucket = {
  key: string;
  limit: number;
  periodSec: number;
  remaining: number;
  resetAt: number;
  tail: Promise<unknown>;
  queued: number;
  /** When each request still waiting to be answered joined the queue */
  waitingSince: number[];
  requests: number;
  waits: number;
  waitedMs: number;
  throttled429: number;
  last429At: number | null;
  lastStatus: number | null;
};

export type BucketSnapshot = {
  key: string;
  limit: number;
  periodSec: number;
  remaining: number;
  resetInMs: number;
  queued: number;
  /** How long the oldest unanswered request has been waiting */
  oldestWaitMs: number;
  requests: number;
  waits: number;
  throttled429: number;
  last429At: number | null;
};

// Shared through globalThis: Next.js loads this module separately for the
// scheduler (instrumentation) and for API routes, and two independent
// queues on one account were tripping Trading 212's limits (1 account
// summary per 5 s) on the 30 November run.
declare global {
  var __OMEGA_T212_BUCKETS__: Map<string, Bucket> | undefined;
}
const buckets: Map<string, Bucket> = (globalThis.__OMEGA_T212_BUCKETS__ ??= new Map());

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Margin after the advertised reset. x-ratelimit-reset is whole seconds on
 * Trading 212's clock, so firing a few ms after it can still land inside
 * the window.
 */
const RESET_MARGIN_MS = 300;

/** "/equity/orders/123" → "GET /equity/orders/{id}" */
export function bucketKey(method: string, path: string) {
  const clean = path.split("?")[0].replace(/\/\d+$/, "/{id}");
  return `${method.toUpperCase()} ${clean}`;
}

function getBucket(key: string): Bucket {
  let b = buckets.get(key);
  if (!b) {
    const seed = SEEDS[key] ?? DEFAULT_SEED;
    b = {
      key,
      limit: seed.limit,
      periodSec: seed.periodSec,
      remaining: seed.limit,
      resetAt: 0,
      tail: Promise.resolve(),
      queued: 0,
      waitingSince: [],
      requests: 0,
      waits: 0,
      waitedMs: 0,
      throttled429: 0,
      last429At: null,
      lastStatus: null,
    };
    buckets.set(key, b);
  }
  return b;
}

/**
 * The docs describe x-ratelimit-reset as a Unix timestamp without a unit.
 * Accept seconds or milliseconds, and treat a small number as a delta.
 */
export function parseReset(raw: string | null, now = Date.now()): number | null {
  if (!raw) return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return null;
  if (n > 1e12) return n; // epoch ms
  if (n > 1e9) return n * 1000; // epoch s
  return now + n * 1000; // seconds until reset
}

function applyHeaders(b: Bucket, headers: Headers) {
  const limit = Number(headers.get("x-ratelimit-limit"));
  const period = Number(headers.get("x-ratelimit-period"));
  const remaining = Number(headers.get("x-ratelimit-remaining"));
  const reset = parseReset(headers.get("x-ratelimit-reset"));

  if (Number.isFinite(limit) && limit > 0) b.limit = limit;
  if (Number.isFinite(period) && period > 0) b.periodSec = period;
  if (headers.has("x-ratelimit-remaining") && Number.isFinite(remaining)) {
    b.remaining = Math.max(0, remaining);
  }
  if (reset) b.resetAt = reset;
}

async function waitForCapacity(b: Bucket) {
  const now = Date.now();

  if (now >= b.resetAt && b.resetAt !== 0) {
    b.remaining = b.limit;
  }

  if (b.remaining > 0) return;

  const resetAt = b.resetAt > now ? b.resetAt : now + b.periodSec * 1000;
  const waitMs = resetAt - now + RESET_MARGIN_MS;

  b.waits++;
  b.waitedMs += waitMs;
  await sleep(waitMs);
  b.remaining = b.limit;
}

export class RateLimitedError extends Error {
  constructor(public readonly key: string) {
    super(`T212_RATE_LIMITED ${key}`);
  }
}

/**
 * Run `request` through the endpoint's queue. `request` must return the raw
 * Response so headers can be read; the body is left for the caller.
 */
export function scheduleRequest(
  key: string,
  request: () => Promise<Response>,
  // Each retry waits for the bucket to reset, so retrying costs time, not
  // extra 429s.
  maxRetries = 6,
): Promise<Response> {
  const b = getBucket(key);
  b.queued++;
  const joinedAt = Date.now();
  b.waitingSince.push(joinedAt);

  const run = async (): Promise<Response> => {
    try {
      for (let attempt = 0; ; attempt++) {
        await waitForCapacity(b);

        // Spend the token before the request so bursts can't overshoot
        // while the previous response's headers are still in flight.
        b.remaining = Math.max(0, b.remaining - 1);
        if (b.resetAt < Date.now()) b.resetAt = Date.now() + b.periodSec * 1000;

        const res = await request();
        b.requests++;
        b.lastStatus = res.status;
        applyHeaders(b, res.headers);

        if (res.status !== 429) return res;

        b.throttled429++;
        b.last429At = Date.now();
        b.remaining = 0;
        // Never retry straight away. On 30 November the advertised reset
        // was already in the past by our clock, so all six retries fired
        // within milliseconds and the run gave up. Wait at least a growing
        // share of the period whatever the header says.
        const floor = Date.now() + Math.min(b.periodSec * 1000, 500 * (attempt + 1)) + RESET_MARGIN_MS;
        b.resetAt = headersHadReset(res.headers) ? Math.max(b.resetAt, floor) : Date.now() + b.periodSec * 1000;

        if (attempt >= maxRetries) throw new RateLimitedError(key);
      }
    } finally {
      b.queued--;
      const i = b.waitingSince.indexOf(joinedAt);
      if (i >= 0) b.waitingSince.splice(i, 1);
    }
  };

  const result = b.tail.then(run, run);
  b.tail = result.catch(() => undefined);
  return result;
}

function headersHadReset(headers: Headers) {
  return parseReset(headers.get("x-ratelimit-reset")) !== null;
}

export function rateLimitSnapshot(now = Date.now()): BucketSnapshot[] {
  return [...buckets.values()].map((b) => ({
    key: b.key,
    limit: b.limit,
    periodSec: b.periodSec,
    remaining: now >= b.resetAt ? b.limit : b.remaining,
    resetInMs: Math.max(0, b.resetAt - now),
    queued: b.queued,
    oldestWaitMs: b.waitingSince.length ? now - Math.min(...b.waitingSince) : 0,
    requests: b.requests,
    waits: b.waits,
    throttled429: b.throttled429,
    last429At: b.last429At,
  }));
}

/**
 * "healthy" | "busy" | "throttled" (429 in the last 5 min).
 *
 * Busy means a request is stuck: it has waited longer than two of its
 * bucket's periods (and at least 10 s). Ordinary spacing, such as the
 * account summary's one call per 5 s, doesn't count.
 */
export function rateLimitHealth(now = Date.now()) {
  const snap = rateLimitSnapshot(now);
  if (snap.some((b) => b.last429At && now - b.last429At < 5 * 60_000)) {
    return "throttled" as const;
  }
  if (snap.some((b) => b.oldestWaitMs > Math.max(10_000, 2 * b.periodSec * 1000))) {
    return "busy" as const;
  }
  return "healthy" as const;
}
