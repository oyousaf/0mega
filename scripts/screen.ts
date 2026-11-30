/**
 * Quarterly halaal screen for every equity on the whitelist.
 *
 *   npm run screen
 *
 * 1. AAOIFI Standard 21 ratios from Yahoo Finance (scripts/screen/fundamentals.py):
 *    debt and cash + interest-bearing securities each under 30% of market
 *    cap, interest income under 5% of revenue.
 * 2. Cross-check against the iShares MSCI USA and World Islamic ETF
 *    holdings. MSCI divides by total assets, so its screen is stricter;
 *    missing from the ETFs is a note, not a fail.
 *
 * Writes data/screening/latest.json (shown on the Compliance tile) and a
 * dated copy, and sends a push notification when an enabled line fails.
 * It never edits the whitelist.
 *
 * Python: OMEGA_SCREEN_PYTHON, else scripts/screen/.venv. Set it up with
 *   python3 -m venv scripts/screen/.venv
 *   scripts/screen/.venv/bin/pip install -r scripts/screen/requirements.txt
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { HALAAL_WHITELIST, type WhitelistEntry } from "@/lib/compliance/halaalWhitelist";
import { classify, type ScreenLine, type ScreenReport } from "@/lib/compliance/screening";
import { dataPath, writeJsonFile } from "@/lib/dataDir";

const YAHOO_SUFFIX: Record<string, string> = {
  XNAS: "", XNYS: "", XLON: ".L", XAMS: ".AS", XCSE: ".CO", XETR: ".DE", XPAR: ".PA", XSWX: ".SW",
};
/** Where Yahoo's code differs from ours */
const YAHOO_OVERRIDE: Record<string, string> = { NVO: "NOVO-B.CO", ROG: "RO.SW" };
const ETF_OVERRIDE: Record<string, string> = { NVO: "NOVO B" };
const COUNTRY: Record<string, string> = {
  US: "United States", GB: "United Kingdom", NL: "Netherlands", DK: "Denmark",
  DE: "Germany", FR: "France", CH: "Switzerland",
};

const ETFS = [
  "251393/ishares-msci-usa-islamic-ucits-etf",
  "251394/ishares-msci-world-islamic-ucits-etf",
];

function yahooTicker(e: WhitelistEntry) {
  return YAHOO_OVERRIDE[e.symbol] ?? `${e.symbol}${YAHOO_SUFFIX[e.exchange.mic] ?? ""}`;
}

function pythonPath() {
  if (process.env.OMEGA_SCREEN_PYTHON) return process.env.OMEGA_SCREEN_PYTHON;
  const venv = join(process.cwd(), "scripts", "screen", ".venv");
  const bin = process.platform === "win32" ? join(venv, "Scripts", "python.exe") : join(venv, "bin", "python");
  if (!existsSync(bin)) throw new Error(`No Python at ${bin}. See the setup notes at the top of scripts/screen.ts.`);
  return bin;
}

type Ratios = { debtPct: number | null; cashPct: number | null; interestPct: number | null; balanceSheetDate: string | null; error?: string };

function fundamentals(lines: { symbol: string; yahoo: string }[]): Promise<Record<string, Ratios>> {
  return new Promise((resolve, reject) => {
    const py = spawn(pythonPath(), ["-I", join(process.cwd(), "scripts", "screen", "fundamentals.py")], {
      stdio: ["pipe", "pipe", "inherit"],
    });
    let out = "";
    py.stdout.on("data", (d) => (out += d));
    py.on("error", reject);
    py.on("close", (code) => {
      if (code !== 0) return reject(new Error(`fundamentals.py exited ${code}`));
      try {
        resolve(JSON.parse(out));
      } catch (error) {
        reject(error);
      }
    });
    py.stdin.end(JSON.stringify(lines));
  });
}

/** Ticker|country pairs held by the Islamic ETFs, and the holdings date */
async function islamicEtfHoldings() {
  const held = new Set<string>();
  let asOf: string | null = null;
  for (const path of ETFS) {
    const url = `https://www.ishares.com/ch/individual/en/products/${path}/1495092304805.ajax?fileType=csv&fileName=holdings&dataType=fund`;
    const res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0 (compatible; omega-screen)" } });
    if (!res.ok) throw new Error(`iShares holdings ${res.status} for ${path}`);
    const text = await res.text();
    asOf ??= text.match(/Fund Holdings as of,"([^"]+)"/)?.[1] ?? null;
    for (const row of text.split(/\r?\n/)) {
      const cols = row.match(/"([^"]*)"/g)?.map((c) => c.slice(1, -1));
      if (cols && cols.length >= 10 && cols[3] === "Equity") held.add(`${cols[0]}|${cols[9]}`);
    }
  }
  return { held, asOf };
}

async function main() {
  const equities = HALAAL_WHITELIST.filter((e) => e.assetClass === "equity");
  console.log(`Screening ${equities.length} equities…`);

  const [ratios, etf] = await Promise.all([
    fundamentals(equities.map((e) => ({ symbol: e.symbol, yahoo: yahooTicker(e) }))),
    islamicEtfHoldings().catch((error) => {
      console.warn("[SCREEN_ETF_FAILED]", error instanceof Error ? error.message : error);
      return { held: new Set<string>(), asOf: null };
    }),
  ]);

  const lines: ScreenLine[] = equities.map((e) => {
    const r = ratios[e.symbol] ?? { debtPct: null, cashPct: null, interestPct: null, balanceSheetDate: null };
    const { status, flags } = classify(r);
    return {
      symbol: e.symbol,
      name: e.name,
      enabled: e.enabled,
      disabledReason: e.disabledReason,
      status,
      flags,
      debtPct: r.debtPct ?? null,
      cashPct: r.cashPct ?? null,
      interestPct: r.interestPct ?? null,
      balanceSheetDate: r.balanceSheetDate ?? null,
      inIslamicEtf: etf.held.has(`${ETF_OVERRIDE[e.symbol] ?? e.symbol}|${COUNTRY[e.exchange.country] ?? ""}`),
      error: r.error,
    };
  });

  const alerts = [
    ...lines.filter((l) => l.enabled && l.status === "fail").map((l) => `${l.symbol} is enabled but fails: ${l.flags.join(", ")}`),
    ...lines
      .filter((l) => !l.enabled && l.disabledReason?.startsWith("AAOIFI_") && (l.status === "pass" || l.status === "near"))
      .map((l) => `${l.symbol} was disabled on ratios and now passes`),
  ];

  const report: ScreenReport = { ranAt: new Date().toISOString(), etfHoldingsAsOf: etf.asOf, lines, alerts };
  await writeJsonFile(dataPath("screening", "latest.json"), report);
  await writeJsonFile(dataPath("screening", `${report.ranAt.slice(0, 10)}.json`), report);

  const fmt = (v: number | null) => (v === null ? "  —  " : `${v.toFixed(1).padStart(5)}%`);
  console.log(`\n${"Line".padEnd(6)} ${"Status".padEnd(7)} ${"Debt".padStart(6)} ${"Cash".padStart(6)} ${"Int.".padStart(6)}  ETF  State`);
  for (const l of lines) {
    console.log(
      `${l.symbol.padEnd(6)} ${l.status.padEnd(7)} ${fmt(l.debtPct)} ${fmt(l.cashPct)} ${fmt(l.interestPct)}  ${l.inIslamicEtf ? " ✓ " : " · "}  ${l.enabled ? "on" : `off (${l.disabledReason})`}`,
    );
  }
  console.log(`\nETF holdings as of ${etf.asOf ?? "unavailable"}`);
  console.log(alerts.length ? `\nALERTS\n- ${alerts.join("\n- ")}` : "\nNo alerts.");

  if (alerts.length) {
    try {
      const { sendPushNotification } = await import("@/lib/notify/push");
      await sendPushNotification("Halaal screen: action needed", alerts.join(" · "));
    } catch (error) {
      console.warn("[SCREEN_PUSH_FAILED]", error instanceof Error ? error.message : error);
    }
  }
  process.exit(0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
