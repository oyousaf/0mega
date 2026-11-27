import { getWhitelistEntry } from "@/lib/compliance/halalWhitelist";
import { GuardedAdapter } from "./guardrails";
import { PaperAdapter } from "./adapters/PaperAdapter";
import { Trading212Adapter } from "./adapters/trading212/Trading212Adapter";
import { t212Configured } from "./adapters/trading212/client";

/**
 * Execution router: the single entry point for placing orders.
 * Every adapter it hands out is wrapped in the guardrails.
 *
 *   OMEGA_BROKER=trading212  whitelisted instruments → Trading 212 (demo
 *                            unless live is explicitly confirmed)
 *   OMEGA_BROKER=paper       everything simulated (default)
 *
 * Forex pairs always stay on the paper sandbox: no halal broker route
 * exists for them.
 */

declare global {
  var __OMEGA_ADAPTERS__: { paper?: GuardedAdapter; t212?: GuardedAdapter } | undefined;
}

function adapters() {
  globalThis.__OMEGA_ADAPTERS__ ??= {};
  return globalThis.__OMEGA_ADAPTERS__;
}

export function brokerMode(): "paper" | "trading212" {
  const wanted = process.env.OMEGA_BROKER?.trim().toLowerCase();
  if (wanted === "trading212" && t212Configured()) return "trading212";
  if (wanted === "trading212") {
    console.warn("[ROUTER] OMEGA_BROKER=trading212 but T212 keys are missing; using paper");
  }
  return "paper";
}

export function paperAdapter(): GuardedAdapter {
  const a = adapters();
  a.paper ??= new GuardedAdapter(new PaperAdapter());
  return a.paper;
}

export function trading212Adapter(): GuardedAdapter | null {
  if (!t212Configured()) return null;
  const a = adapters();
  a.t212 ??= new GuardedAdapter(new Trading212Adapter());
  return a.t212;
}

export function getExecutionAdapter(symbol: string): GuardedAdapter {
  const entry = getWhitelistEntry(symbol);
  if (entry && brokerMode() === "trading212") {
    return trading212Adapter() ?? paperAdapter();
  }
  return paperAdapter();
}

/** The adapter whose account the dashboard reports on */
export function primaryAdapter(): GuardedAdapter {
  return brokerMode() === "trading212" ? (trading212Adapter() ?? paperAdapter()) : paperAdapter();
}
