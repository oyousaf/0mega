/**
 * Quarterly AAOIFI ratio screen: shared types, thresholds and the reader
 * the compliance API uses. The screen itself runs from `npm run screen`
 * (scripts/screen.ts) and writes data/screening/latest.json.
 *
 * It only reports. Switching a line off stays a decision made in
 * halaalWhitelist.ts, because ratios are one part of a ruling.
 */

import { dataPath, readJsonFile } from "@/lib/dataDir";

/** AAOIFI Standard 21 limits, in percent */
export const LIMITS = { debtPct: 30, cashPct: 30, interestPct: 5 } as const;
/** Within this share of a limit counts as "near" */
export const NEAR_FRACTION = 0.85;

export type ScreenStatus = "pass" | "near" | "fail" | "nodata";

export type ScreenLine = {
  symbol: string;
  name: string;
  enabled: boolean;
  disabledReason?: string;
  status: ScreenStatus;
  /** Which ratios are at or over their limit, or near it */
  flags: string[];
  debtPct: number | null;
  cashPct: number | null;
  interestPct: number | null;
  balanceSheetDate: string | null;
  inIslamicEtf: boolean;
  error?: string;
};

export type ScreenReport = {
  ranAt: string;
  etfHoldingsAsOf: string | null;
  lines: ScreenLine[];
  /** Enabled lines that now fail, and ratio-disabled lines that now pass */
  alerts: string[];
};

export function classify(r: { debtPct: number | null; cashPct: number | null; interestPct: number | null }) {
  const flags: string[] = [];
  let status: ScreenStatus = "pass";
  for (const key of ["debtPct", "cashPct", "interestPct"] as const) {
    const v = r[key];
    if (v === null) continue;
    const label = key.replace("Pct", "");
    if (v >= LIMITS[key]) {
      flags.push(`${label} ${v}% ≥ ${LIMITS[key]}%`);
      status = "fail";
    } else if (v >= LIMITS[key] * NEAR_FRACTION) {
      flags.push(`${label} ${v}% (limit ${LIMITS[key]}%)`);
      if (status === "pass") status = "near";
    }
  }
  if (status === "pass" && (r.debtPct === null || r.cashPct === null)) status = "nodata";
  return { status, flags };
}

export function latestScreen() {
  return readJsonFile<ScreenReport>(dataPath("screening", "latest.json"));
}
