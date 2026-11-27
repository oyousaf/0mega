import { NextResponse } from "next/server";
import { getForexQuote, QuoteUnavailableError } from "@/lib/marketData/quotes";

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ pair: string }> },
) {
  const { pair } = await params;

  try {
    const quote = await getForexQuote(pair);
    return NextResponse.json({
      source: quote.source,
      pair: quote.symbol,
      price: quote.price,
      at: quote.at,
    });
  } catch (error) {
    // Never turn a provider failure into a fabricated market price.
    return NextResponse.json(
      {
        pair: pair.toUpperCase(),
        error: "price_unavailable",
        attempts: error instanceof QuoteUnavailableError ? error.attempts : undefined,
      },
      { status: 503 },
    );
  }
}
