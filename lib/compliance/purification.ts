import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { dataPath } from "@/lib/dataDir";
import { getWhitelistEntry } from "@/lib/compliance/halaalWhitelist";
import {
  t212Configured,
  t212Request,
  type T212Dividend,
  type T212Page,
} from "@/lib/execution/adapters/trading212/client";
import { resolveTicker } from "@/lib/execution/adapters/trading212/instrumentResolver";

/**
 * Dividend purification tracker
 * -------------------------------------------------
 * Pulls dividend payouts from Trading 212 (/equity/history/dividends) and
 * appends each new one to a CSV with the purification amount owed to
 * charity, so the year-end total is ready without manual bookkeeping.
 *
 *   Default percentage   OMEGA_PURIFICATION_PCT (default 5)
 *   Per-instrument       purificationPct in halaalWhitelist.ts
 *   Interest payments    always 100% (riba is purified in full)
 *   CSV location         OMEGA_PURIFICATION_CSV or data/purification/dividends.csv
 *
 * Deduplicated on Trading 212's `reference`, so re-syncing is safe.
 */

const SYNC_EVERY_MS = 6 * 60 * 60_000;
const MAX_PAGES = 40;

const HEADER = [
  "paid_on",
  "symbol",
  "broker_ticker",
  "isin",
  "type",
  "quantity",
  "gross_per_share",
  "ticker_currency",
  "amount",
  "currency",
  "on_whitelist",
  "purification_pct",
  "purification_amount",
  "reference",
  "recorded_at",
] as const;

export type PurificationRow = {
  paidOn: string;
  symbol: string;
  brokerTicker: string;
  isin: string;
  type: string;
  quantity: number;
  grossPerShare: number;
  tickerCurrency: string;
  amount: number;
  currency: string;
  onWhitelist: boolean;
  purificationPct: number;
  purificationAmount: number;
  reference: string;
  recordedAt: string;
};

declare global {
  var __OMEGA_PURIFICATION_TIMER__: ReturnType<typeof setInterval> | undefined;
  var __OMEGA_PURIFICATION_STATE__:
    | { lastSyncAt: number | null; lastError: string | null; syncing: boolean }
    | undefined;
}

function syncState() {
  globalThis.__OMEGA_PURIFICATION_STATE__ ??= { lastSyncAt: null, lastError: null, syncing: false };
  return globalThis.__OMEGA_PURIFICATION_STATE__;
}

export function csvPath() {
  return process.env.OMEGA_PURIFICATION_CSV?.trim() || dataPath("purification", "dividends.csv");
}

export function defaultPurificationPct() {
  const pct = Number(process.env.OMEGA_PURIFICATION_PCT ?? 5);
  return Number.isFinite(pct) && pct >= 0 && pct <= 100 ? pct : 5;
}

function purificationPctFor(symbol: string, type: string) {
  if (type.toUpperCase().includes("INTEREST")) return 100;
  return getWhitelistEntry(symbol)?.purificationPct ?? defaultPurificationPct();
}

/* -------------------------------------------------
   CSV
-------------------------------------------------- */

function escapeCsv(value: string | number | boolean) {
  const text = String(value);
  // Leading = + - @ would run as a formula when opened in a spreadsheet.
  const safe = /^[=+\-@]/.test(text) && !/^-?\d/.test(text) ? `'${text}` : text;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') {
        quoted = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ",") {
      out.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

export async function readPurificationRows(): Promise<PurificationRow[]> {
  let text: string;
  try {
    text = await readFile(csvPath(), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }

  const lines = text.split(/\r?\n/).filter(Boolean);
  return lines.slice(1).map((line) => {
    const c = parseCsvLine(line);
    return {
      paidOn: c[0],
      symbol: c[1],
      brokerTicker: c[2],
      isin: c[3],
      type: c[4],
      quantity: Number(c[5]),
      grossPerShare: Number(c[6]),
      tickerCurrency: c[7],
      amount: Number(c[8]),
      currency: c[9],
      onWhitelist: c[10] === "true",
      purificationPct: Number(c[11]),
      purificationAmount: Number(c[12]),
      reference: c[13],
      recordedAt: c[14],
    };
  });
}

async function appendRows(rows: PurificationRow[]) {
  if (!rows.length) return;

  const path = csvPath();
  await mkdir(dirname(path), { recursive: true });

  let needsHeader = false;
  try {
    await readFile(path, "utf8").then((t) => {
      needsHeader = t.trim().length === 0;
    });
  } catch {
    needsHeader = true;
  }

  const body = rows
    .map((r) =>
      [
        r.paidOn,
        r.symbol,
        r.brokerTicker,
        r.isin,
        r.type,
        r.quantity,
        r.grossPerShare,
        r.tickerCurrency,
        r.amount.toFixed(2),
        r.currency,
        r.onWhitelist,
        r.purificationPct,
        r.purificationAmount.toFixed(2),
        r.reference,
        r.recordedAt,
      ]
        .map(escapeCsv)
        .join(","),
    )
    .join("\n");

  await appendFile(path, `${needsHeader ? `${HEADER.join(",")}\n` : ""}${body}\n`, "utf8");
}

/* -------------------------------------------------
   Logging API
-------------------------------------------------- */

function toRow(d: T212Dividend): PurificationRow {
  const resolved = resolveTicker(d.ticker);
  const symbol = resolved?.symbol ?? d.ticker.split("_")[0].replace(/[a-z]+$/, "");
  const amount = Number(d.amount) || 0;
  const pct = purificationPctFor(symbol, d.type ?? "");

  return {
    paidOn: d.paidOn,
    symbol,
    brokerTicker: d.ticker,
    isin: d.instrument?.isin ?? resolved?.isin ?? "",
    type: d.type ?? "DIVIDEND",
    quantity: Number(d.quantity) || 0,
    grossPerShare: Number(d.grossAmountPerShare) || 0,
    tickerCurrency: d.tickerCurrency ?? d.instrument?.currency ?? "",
    amount,
    currency: d.currency ?? "",
    onWhitelist: Boolean(getWhitelistEntry(symbol)),
    purificationPct: pct,
    purificationAmount: (amount * pct) / 100,
    reference: d.reference,
    recordedAt: new Date().toISOString(),
  };
}

/** Record dividends from any source (also usable for manual entries) */
export async function logDividends(dividends: T212Dividend[]) {
  const seen = new Set((await readPurificationRows()).map((r) => r.reference));
  const fresh = dividends.filter((d) => d.reference && !seen.has(d.reference)).map(toRow);
  fresh.sort((a, b) => a.paidOn.localeCompare(b.paidOn));
  await appendRows(fresh);
  return fresh;
}

function stripApiPrefix(path: string) {
  return path.replace(/^https?:\/\/[^/]+/, "").replace(/^\/api\/v0/, "");
}

export async function syncDividends() {
  const s = syncState();
  if (!t212Configured() || s.syncing) return [];
  s.syncing = true;

  try {
    const seen = new Set((await readPurificationRows()).map((r) => r.reference));
    const collected: T212Dividend[] = [];
    let path: string | null = "/equity/history/dividends?limit=50";

    for (let page = 0; path && page < MAX_PAGES; page++) {
      const res: T212Page<T212Dividend> = await t212Request<T212Page<T212Dividend>>(path);
      const items = res?.items ?? [];
      collected.push(...items);

      // Newest first: a page that is entirely known means we're caught up.
      if (items.length && items.every((d) => seen.has(d.reference))) break;
      path = res?.nextPagePath ? stripApiPrefix(res.nextPagePath) : null;
    }

    const fresh = await logDividends(collected);
    s.lastSyncAt = Date.now();
    s.lastError = null;

    if (fresh.length) {
      console.log("[PURIFICATION] recorded dividends", {
        count: fresh.length,
        purification: fresh.reduce((sum, r) => sum + r.purificationAmount, 0).toFixed(2),
      });
    }
    return fresh;
  } catch (error) {
    s.lastError = error instanceof Error ? error.message : String(error);
    console.error("[PURIFICATION_SYNC_FAILED]", error);
    return [];
  } finally {
    s.syncing = false;
  }
}

export function startPurificationTracker() {
  if (!t212Configured() || globalThis.__OMEGA_PURIFICATION_TIMER__) return;

  // Delay the first sync so it doesn't compete with instrument loading.
  setTimeout(() => void syncDividends(), 90_000).unref?.();
  globalThis.__OMEGA_PURIFICATION_TIMER__ = setInterval(() => void syncDividends(), SYNC_EVERY_MS);
  globalThis.__OMEGA_PURIFICATION_TIMER__.unref?.();
}

/* -------------------------------------------------
   Summary for the dashboard
-------------------------------------------------- */

export async function purificationSummary(year = new Date().getUTCFullYear()) {
  let rows: PurificationRow[] = [];
  let readError: string | null = null;
  try {
    rows = await readPurificationRows();
  } catch (error) {
    readError = error instanceof Error ? error.message : String(error);
  }

  const thisYear = rows.filter((r) => r.paidOn?.startsWith(String(year)));
  const byCurrency = new Map<string, { received: number; purify: number }>();
  for (const r of thisYear) {
    const c = byCurrency.get(r.currency) ?? { received: 0, purify: 0 };
    c.received += r.amount;
    c.purify += r.purificationAmount;
    byCurrency.set(r.currency, c);
  }

  return {
    year,
    defaultPct: defaultPurificationPct(),
    payouts: thisYear.length,
    totals: [...byCurrency.entries()].map(([currency, t]) => ({
      currency,
      received: Number(t.received.toFixed(2)),
      purify: Number(t.purify.toFixed(2)),
    })),
    recent: [...rows].sort((a, b) => b.paidOn.localeCompare(a.paidOn)).slice(0, 8),
    sync: { ...syncState(), configured: t212Configured() },
    readError,
  };
}
