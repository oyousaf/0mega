import { NextResponse } from "next/server";
import { kronosEnabled, kronosSidecarStatus, kronosSummary } from "@/lib/shadow/kronos";

export const dynamic = "force-dynamic";

export async function GET() {
  if (!kronosEnabled()) {
    return NextResponse.json({ enabled: false, sidecar: kronosSidecarStatus() });
  }
  try {
    return NextResponse.json({ enabled: true, ...(await kronosSummary()) });
  } catch (err) {
    console.error("[KRONOS_SUMMARY_FAILED]", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Summary failed" },
      { status: 503 },
    );
  }
}
