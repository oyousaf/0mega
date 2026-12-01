import type { SessionStatus } from "@/lib/market/sessions";

export type SystemStatus = {
  now: number;
  sessions: SessionStatus[];
  broker: { mode: string; id: string; simulated: boolean; forexSandbox: boolean };
  crypto?: { enabled: boolean; broker: string | null };
  rateLimit: {
    health: "healthy" | "busy" | "throttled";
    buckets: {
      key: string;
      limit: number;
      periodSec: number;
      remaining: number;
      resetInMs: number;
      queued: number;
      oldestWaitMs?: number;
      requests: number;
      throttled429: number;
    }[];
    twelveData: { used: number; limit: number; engineReserve: number };
  };
  resolver: {
    configured: boolean;
    env: string;
    fetchedAt: number | null;
    resolved: number;
    unresolved: { symbol: string; reason: string }[];
    lastError: string | null;
  };
  engine: { running: boolean };
};

export type CompliancePayload = {
  screening: {
    standard: string;
    source: string;
    lastReviewed: string;
    reviewDue: string;
    overdue: boolean;
  };
  /** Latest quarterly AAOIFI ratio screen (npm run screen); null until one has run */
  ratioScreen: {
    ranAt: string;
    etfHoldingsAsOf: string | null;
    pass: number;
    near: { symbol: string; flags: string[] }[];
    fail: { symbol: string; enabled: boolean; flags: string[] }[];
    noData: string[];
    alerts: string[];
  } | null;
  whitelist: {
    total: number;
    enabled: number;
    regions: { region: string; total: number; enabled: number; unresolved: string[] }[];
    resolverReady: boolean;
  };
  guard: {
    checked: number;
    passed: number;
    blocked: number;
    recent: { at: number; symbol: string; side: string; reason: string; broker: string }[];
  };
  purification: {
    year: number;
    defaultPct: number;
    payouts: number;
    totals: { currency: string; received: number; purify: number }[];
    recent: {
      paidOn: string;
      symbol: string;
      amount: number;
      currency: string;
      purificationPct: number;
      purificationAmount: number;
      reference: string;
    }[];
    sync: { configured: boolean; lastSyncAt: number | null; lastError: string | null };
    readError: string | null;
  };
};

export type AllocationPayload = {
  broker: string;
  simulated: boolean;
  currency: string;
  cash: number;
  regions: { region: string; value: number }[];
  holdings: { symbol: string; region: string; value: number }[];
};

export type SurfacePayload = {
  windows: number[];
  assets: {
    symbol: string;
    region: string;
    lastDate: string | null;
    cells: { window: number; momentum: number | null; volatility: number | null }[];
  }[];
  coverage: { withData: number; universe: number; failed: { symbol: string; error?: string }[] };
};

export type KronosScore = {
  resolved: number;
  hitRate: number | null;
  zScore: number | null;
  brier: number | null;
  maeBps: number | null;
  naiveMaeBps: number | null;
  coverage80: number | null;
};

export type KronosSidecar = {
  enabled: boolean;
  lastOkAt: string | null;
  lastErrorAt: string | null;
  lastError: string | null;
  lastLatencyMs: number | null;
  backingOff: boolean;
};

export type KronosPayload =
  | { enabled: false; sidecar: KronosSidecar }
  | {
      enabled: true;
      sidecar: KronosSidecar;
      config: { horizonBars: number; everyNBars: number; samples: number };
      pending: number;
      expired: number;
      overall: KronosScore;
      bySymbol: (KronosScore & { symbol: string })[];
      latest: {
        symbol: string;
        model: string;
        baseTs: string;
        targetTs: string;
        probUp: number;
        expectedReturnBps: number;
        predVolAnn: number | null;
        bandBps: [number, number];
      }[];
    };

export type TrendRun = {
  run_date: string;
  status: string;
  started_at: string;
  finished_at: string | null;
  summary: {
    above?: number;
    stale?: string[];
    exits?: { symbol: string; ok: boolean; error?: string }[];
    entries?: { symbol: string; ok: boolean; error?: string }[];
    error?: string;
  } | null;
};

export type TrendLeg = {
  id: string;
  label: string;
  enabled: boolean;
  scheduled: boolean;
  lastError: string | null;
  nextRunAt: number | null;
  universe: number;
  totalSlots: number;
  bandPct?: number;
  asOf: string;
  missing: string[];
  rows: {
    symbol: string;
    close: number;
    sma200: number;
    distancePct: number;
    above: boolean;
    buyLevel: number;
    sellLevel: number;
    asOf: string;
    currency: string;
    held: boolean;
    qty: number | null;
    entryPrice: number | null;
    openedAt: string | null;
  }[];
  runs: TrendRun[];
};

export type TrendPayload = {
  legs: TrendLeg[];
  eodhd: { day: string; calls: number; budget: number; remaining: number } | null;
};
