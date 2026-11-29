import { NextResponse } from "next/server";
import { getWhitelistEntry, REGIONS } from "@/lib/compliance/halaalWhitelist";
import { primaryAdapter } from "@/lib/execution/router";
import { convert } from "@/lib/marketData/fx";

export const dynamic = "force-dynamic";

/**
 * Allocation of held spot positions by region, in the account currency.
 * Forex sandbox trades are simulated margin-style lots with no notional
 * holding, so they are excluded.
 */
export async function GET() {
  const adapter = primaryAdapter();

  try {
    const [account, positions] = await Promise.all([
      adapter.getAccount(),
      adapter.getPositions(),
    ]);

    const totals = new Map<string, number>(REGIONS.map((r) => [r, 0]));
    const holdings: { symbol: string; region: string; value: number }[] = [];

    for (const p of positions) {
      const entry = getWhitelistEntry(p.symbol);
      if (!entry || p.qty <= 0) continue;

      const value = adapter.capabilities.simulated
        ? await convert(p.avgPrice * p.qty, entry.exchange.currency, account.currency)
        : p.marketValue;

      totals.set(entry.region, (totals.get(entry.region) ?? 0) + value);
      holdings.push({ symbol: p.symbol, region: entry.region, value });
    }

    return NextResponse.json({
      broker: adapter.id,
      simulated: adapter.capabilities.simulated,
      currency: account.currency,
      cash: account.cashAvailable,
      regions: [...totals.entries()].map(([region, value]) => ({ region, value })),
      holdings: holdings.sort((a, b) => b.value - a.value),
    });
  } catch (error) {
    console.error("[ALLOCATION_FAILED]", error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "allocation_unavailable" },
      { status: 503 },
    );
  }
}
