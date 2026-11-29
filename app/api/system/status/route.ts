import { NextResponse } from "next/server";
import { getAllSessions } from "@/lib/market/sessions";
import {
  rateLimitHealth,
  rateLimitSnapshot,
} from "@/lib/execution/adapters/trading212/rateLimiter";
import { resolverStatus } from "@/lib/execution/adapters/trading212/instrumentResolver";
import { binanceAdapter, brokerMode, primaryAdapter } from "@/lib/execution/router";
import { binanceWeight } from "@/lib/execution/adapters/binance/client";
import { cryptoEnabled } from "@/lib/compliance/halaalWhitelist";
import { twelveDataUsage } from "@/lib/marketData/twelveData";
import { forexSandboxEnabled } from "@/lib/execution/guardrails";

export const dynamic = "force-dynamic";

export async function GET() {
  const now = Date.now();
  const adapter = primaryAdapter();

  return NextResponse.json({
    now,
    sessions: getAllSessions(now),
    broker: {
      mode: brokerMode(),
      id: adapter.id,
      simulated: adapter.capabilities.simulated,
      forexSandbox: forexSandboxEnabled(),
    },
    rateLimit: {
      health: rateLimitHealth(now),
      buckets: rateLimitSnapshot(now),
      twelveData: twelveDataUsage(now),
    },
    resolver: resolverStatus(),
    crypto: {
      enabled: cryptoEnabled(),
      broker: binanceAdapter()?.id ?? null,
      weight: binanceWeight(),
    },
    engine: { running: Boolean(globalThis.__OMEGA_ENGINE_RUNNING__) },
  });
}
