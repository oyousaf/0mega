import { NextResponse } from "next/server";
import {
  HALAAL_WHITELIST,
  REGIONS,
  SCREENING,
} from "@/lib/compliance/halaalWhitelist";
import { purificationSummary } from "@/lib/compliance/purification";
import { guardActivity } from "@/lib/execution/guardrails";
import { resolverStatus } from "@/lib/execution/adapters/trading212/instrumentResolver";

export const dynamic = "force-dynamic";

export async function GET() {
  const resolver = resolverStatus();
  const unresolved = new Set(resolver.unresolved.map((u) => u.symbol));

  const regions = REGIONS.map((region) => {
    const entries = HALAAL_WHITELIST.filter((e) => e.region === region);
    return {
      region,
      total: entries.length,
      enabled: entries.filter((e) => e.enabled).length,
      unresolved: entries.filter((e) => unresolved.has(e.symbol)).map((e) => e.symbol),
    };
  });

  const guard = guardActivity();

  return NextResponse.json({
    screening: {
      ...SCREENING,
      overdue: Date.now() > new Date(SCREENING.reviewDue).getTime(),
    },
    whitelist: {
      total: HALAAL_WHITELIST.length,
      enabled: HALAAL_WHITELIST.filter((e) => e.enabled).length,
      regions,
      resolverReady: resolver.fetchedAt !== null,
    },
    guard: {
      checked: guard.checked,
      passed: guard.passed,
      blocked: guard.blocked,
      recent: guard.recent.slice(0, 6),
    },
    purification: await purificationSummary(),
  });
}
