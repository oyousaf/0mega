import { NextResponse } from "next/server";
import { getCryptoQuote, QuoteUnavailableError } from "@/lib/marketData/quotes";

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ symbol: string }> },
) {
  const { symbol } = await params;

  try {
    const quote = await getCryptoQuote(symbol);
    return NextResponse.json({
      source: quote.source,
      symbol: quote.symbol,
      price: quote.price,
      at: quote.at,
    });
  } catch (error) {
    // Never turn a provider failure into a fabricated market price.
    return NextResponse.json(
      {
        symbol: symbol.toUpperCase(),
        error: "price_unavailable",
        attempts: error instanceof QuoteUnavailableError ? error.attempts : undefined,
      },
      { status: 503 },
    );
  }
}
