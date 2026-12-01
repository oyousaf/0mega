import { NextResponse } from "next/server";
import { benchmarkSeries } from "@/lib/benchmark/benchmark";
import { primaryAdapter } from "@/lib/execution/router";
import { convert } from "@/lib/marketData/fx";

export const dynamic = "force-dynamic";

async function liveTotal() {
  try {
    const adapter = primaryAdapter();
    if (adapter.capabilities.simulated) return null;
    const a = await adapter.getAccount();
    return a.currency === "GBP" ? a.totalValue : await convert(a.totalValue, a.currency, "GBP");
  } catch {
    return null;
  }
}

export async function GET() {
  try {
    return NextResponse.json(await benchmarkSeries(await liveTotal()));
  } catch (err) {
    console.error("Benchmark route failed", err);
    return NextResponse.json({ error: "benchmark_failed" }, { status: 500 });
  }
}
