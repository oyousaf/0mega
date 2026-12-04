import {
  HALAAL_WHITELIST,
  type WhitelistEntry,
} from "@/lib/compliance/halaalWhitelist";
import { dataPath, readJsonFile, writeJsonFile } from "@/lib/dataDir";
import {
  t212Configured,
  t212Env,
  t212Request,
  type T212Exchange,
  type T212Instrument,
} from "./client";

/**
 * Dynamic instrument resolver
 * -------------------------------------------------
 * Fetches /equity/metadata/instruments (1 req / 50s) and
 * /equity/metadata/exchanges (1 req / 30s) on startup, caches both in
 * memory and on disk, and maps every whitelist entry to an exact Trading 212
 * ticker by ISIN. A restart within CACHE_TTL reuses the disk copy, so the
 * engine isn't stuck behind the 50-second instruments limit.
 */

const CACHE_TTL_MS = 12 * 60 * 60_000;
const REFRESH_MS = 6 * 60 * 60_000;

export type ResolvedInstrument = {
  symbol: string;
  ticker: string;
  isin: string;
  currency: string;
  type: string;
  name: string;
  workingScheduleId: number;
  maxOpenQuantity: number | null;
  entry: WhitelistEntry;
};

export type UnresolvedInstrument = {
  symbol: string;
  isin: string;
  reason: "NOT_OFFERED" | "DISABLED" | "TYPE_MISMATCH";
};

type CacheFile = {
  env: string;
  fetchedAt: number;
  instruments: T212Instrument[];
  exchanges: T212Exchange[];
};

type State = {
  fetchedAt: number | null;
  source: "network" | "disk" | null;
  bySymbol: Map<string, ResolvedInstrument>;
  byTicker: Map<string, ResolvedInstrument>;
  unresolved: UnresolvedInstrument[];
  schedules: Map<number, { at: number; type: string }[]>;
  instrumentCount: number;
  lastError: string | null;
};

declare global {
  var __OMEGA_T212_RESOLVER__: State | undefined;
  var __OMEGA_T212_RESOLVER_LOADING__: Promise<void> | undefined;
  var __OMEGA_T212_RESOLVER_TIMER__: ReturnType<typeof setInterval> | undefined;
}

function state(): State {
  globalThis.__OMEGA_T212_RESOLVER__ ??= {
    fetchedAt: null,
    source: null,
    bySymbol: new Map(),
    byTicker: new Map(),
    unresolved: [],
    schedules: new Map(),
    instrumentCount: 0,
    lastError: null,
  };
  return globalThis.__OMEGA_T212_RESOLVER__;
}

const cachePath = () => dataPath("t212", `metadata-${t212Env()}.json`);

/* -------------------------------------------------
   Matching
-------------------------------------------------- */

function score(entry: WhitelistEntry, inst: T212Instrument) {
  let s = 0;
  const short = inst.shortName?.toUpperCase();
  if (short === entry.symbol) s += 8;
  if (inst.currencyCode === entry.exchange.currency) s += 4;
  if (inst.isin === entry.isin) s += 2; // primary line beats a fallback ADR
  if (inst.ticker.toUpperCase().startsWith(entry.symbol)) s += 1;
  return s;
}

function buildIndex(instruments: T212Instrument[], exchanges: T212Exchange[]) {
  const byIsin = new Map<string, T212Instrument[]>();
  for (const inst of instruments) {
    if (!inst?.isin || !inst.ticker) continue;
    const list = byIsin.get(inst.isin) ?? [];
    list.push(inst);
    byIsin.set(inst.isin, list);
  }

  const bySymbol = new Map<string, ResolvedInstrument>();
  const byTicker = new Map<string, ResolvedInstrument>();
  const unresolved: UnresolvedInstrument[] = [];
  const claimed = new Set<string>();

  for (const entry of HALAAL_WHITELIST) {
    // Disabled equities still resolve so held positions can be sold
    // (the guardrails block buys). Only crypto, which Trading 212 doesn't
    // carry, is skipped.
    if (!entry.enabled && entry.assetClass === "crypto") {
      unresolved.push({ symbol: entry.symbol, isin: entry.isin, reason: "DISABLED" });
      continue;
    }

    const isins = [entry.isin, ...(entry.fallbackIsins ?? [])];
    const offered = isins.flatMap((isin) => byIsin.get(isin) ?? []);
    const candidates = offered
      .filter((inst) => entry.brokerTypes.includes(inst.type))
      .filter((inst) => !claimed.has(inst.ticker))
      .sort((a, b) => score(entry, b) - score(entry, a));

    const best = candidates[0];

    if (!best) {
      unresolved.push({
        symbol: entry.symbol,
        isin: entry.isin,
        reason: offered.length ? "TYPE_MISMATCH" : "NOT_OFFERED",
      });
      continue;
    }

    claimed.add(best.ticker);

    const resolved: ResolvedInstrument = {
      symbol: entry.symbol,
      ticker: best.ticker,
      isin: best.isin,
      currency: best.currencyCode,
      type: best.type,
      name: best.name,
      workingScheduleId: best.workingScheduleId,
      maxOpenQuantity: Number.isFinite(best.maxOpenQuantity) ? Number(best.maxOpenQuantity) : null,
      entry,
    };

    bySymbol.set(entry.symbol, resolved);
    byTicker.set(best.ticker, resolved);
  }

  const schedules = new Map<number, { at: number; type: string }[]>();
  for (const exchange of exchanges ?? []) {
    for (const schedule of exchange.workingSchedules ?? []) {
      const events = (schedule.timeEvents ?? [])
        .map((e) => ({ at: new Date(e.date).getTime(), type: e.type }))
        .filter((e) => Number.isFinite(e.at))
        .sort((a, b) => a.at - b.at);
      schedules.set(schedule.id, events);
    }
  }

  return { bySymbol, byTicker, unresolved, schedules };
}

function apply(file: CacheFile, source: "network" | "disk") {
  const s = state();
  const index = buildIndex(file.instruments, file.exchanges);
  s.bySymbol = index.bySymbol;
  s.byTicker = index.byTicker;
  s.unresolved = index.unresolved;
  s.schedules = index.schedules;
  s.fetchedAt = file.fetchedAt;
  s.source = source;
  s.instrumentCount = file.instruments.length;
  s.lastError = null;

  console.log("[T212_RESOLVER] ready", {
    source,
    instruments: file.instruments.length,
    resolved: index.bySymbol.size,
    unresolved: index.unresolved
      .filter((u) => u.reason !== "DISABLED")
      .map((u) => `${u.symbol}:${u.reason}`),
  });
}

async function fetchFromNetwork() {
  const [instruments, exchanges] = await Promise.all([
    t212Request<T212Instrument[]>("/equity/metadata/instruments", { timeoutMs: 60_000 }),
    t212Request<T212Exchange[]>("/equity/metadata/exchanges", { timeoutMs: 30_000 }),
  ]);

  if (!Array.isArray(instruments) || !instruments.length) {
    throw new Error("T212_INSTRUMENTS_EMPTY");
  }

  const file: CacheFile = {
    env: t212Env(),
    fetchedAt: Date.now(),
    instruments,
    exchanges: Array.isArray(exchanges) ? exchanges : [],
  };

  apply(file, "network");

  try {
    await writeJsonFile(cachePath(), file);
  } catch (error) {
    console.warn("[T212_RESOLVER] disk cache write failed", error);
  }
}

/* -------------------------------------------------
   Public API
-------------------------------------------------- */

export async function loadInstruments(force = false): Promise<void> {
  if (!t212Configured()) return;
  if (globalThis.__OMEGA_T212_RESOLVER_LOADING__) {
    return globalThis.__OMEGA_T212_RESOLVER_LOADING__;
  }

  const run = async () => {
    if (!force) {
      const cached = await readJsonFile<CacheFile>(cachePath());
      if (
        cached &&
        cached.env === t212Env() &&
        Date.now() - cached.fetchedAt < CACHE_TTL_MS &&
        Array.isArray(cached.instruments)
      ) {
        apply(cached, "disk");
        return;
      }
    }

    try {
      await fetchFromNetwork();
    } catch (error) {
      state().lastError = error instanceof Error ? error.message : String(error);
      console.error("[T212_RESOLVER] refresh failed", error);
      throw error;
    }
  };

  globalThis.__OMEGA_T212_RESOLVER_LOADING__ = run().finally(() => {
    globalThis.__OMEGA_T212_RESOLVER_LOADING__ = undefined;
  });

  return globalThis.__OMEGA_T212_RESOLVER_LOADING__;
}

/** Load on startup and refresh in the background every REFRESH_MS */
export function startInstrumentResolver() {
  if (!t212Configured() || globalThis.__OMEGA_T212_RESOLVER_TIMER__) return;

  void loadInstruments().catch(() => undefined);

  globalThis.__OMEGA_T212_RESOLVER_TIMER__ = setInterval(() => {
    void loadInstruments(true).catch(() => undefined);
  }, REFRESH_MS);
  globalThis.__OMEGA_T212_RESOLVER_TIMER__.unref?.();
}

export async function ensureInstrumentsLoaded() {
  if (state().fetchedAt === null) await loadInstruments();
}

export function resolveSymbol(symbol: string): ResolvedInstrument | null {
  return state().bySymbol.get(symbol.trim().toUpperCase()) ?? null;
}

export function resolveTicker(ticker: string): ResolvedInstrument | null {
  return state().byTicker.get(ticker) ?? null;
}

/**
 * Regular-session state from Trading 212's working schedule, which covers
 * exchange holidays and half days. null when the schedule is unknown.
 * Pre-market (from 21:00 ET the evening before, since 6 Dec 2026),
 * after-hours and overnight count as closed: only OPEN and BREAK_END
 * events open the gate, so orders only go in during the regular session.
 *
 * null as well once `now` is past the last loaded event: a schedule that
 * has run out (refreshes failing, an old disk cache) says nothing about
 * now, and its final OPEN must not hold the gate open indefinitely.
 */
export function isScheduleOpen(workingScheduleId: number, now = Date.now()): boolean | null {
  const events = state().schedules.get(workingScheduleId);
  if (!events?.length) return null;
  if (now >= events[events.length - 1].at) return null;

  let last: { at: number; type: string } | null = null;
  for (const e of events) {
    if (e.at > now) break;
    last = e;
  }

  if (!last) return null;
  return last.type === "OPEN" || last.type === "BREAK_END";
}

export function resolverStatus() {
  const s = state();
  return {
    configured: t212Configured(),
    env: t212Env(),
    fetchedAt: s.fetchedAt,
    source: s.source,
    instrumentCount: s.instrumentCount,
    resolved: s.bySymbol.size,
    unresolved: s.unresolved.filter((u) => u.reason !== "DISABLED"),
    lastError: s.lastError,
  };
}
