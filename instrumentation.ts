export function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;

  // Broker metadata and dividend tracking run whenever Trading 212 keys are
  // present, independent of the trading engine.
  void import("@/lib/execution/adapters/trading212/instrumentResolver")
    .then(({ startInstrumentResolver }) => startInstrumentResolver())
    .catch((error: unknown) => console.error("[T212_RESOLVER_STARTUP_FAILED]", error));

  void import("@/lib/compliance/purification")
    .then(({ startPurificationTracker }) => startPurificationTracker())
    .catch((error: unknown) => console.error("[PURIFICATION_STARTUP_FAILED]", error));

  // Daily account value for the comparison against the Islamic index ETF.
  void import("@/lib/benchmark/benchmark")
    .then(({ startBenchmarkRecorder }) => startBenchmarkRecorder())
    .catch((error: unknown) => console.error("[BENCHMARK_STARTUP_FAILED]", error));

  if (process.env.OMEGA_ENGINE_ENABLED?.toLowerCase() !== "true") return;

  // Daily Trend 200 on the US whitelist (OMEGA_DAILY_TREND=false to stop).
  if (process.env.OMEGA_DAILY_TREND?.trim().toLowerCase() !== "false") {
    void import("@/lib/strategies/trend200")
      .then(({ startTrendScheduler }) => startTrendScheduler())
      .catch((error: unknown) => console.error("[TREND_200_STARTUP_FAILED]", error));
  }

  setTimeout(() => {
    void import("@/lib/engine/priceLoop")
      .then(({ startPriceLoop }) => startPriceLoop())
      .catch((error: unknown) => {
        console.error("[ENGINE_STARTUP_FAILED]", error);
      });
  }, 1_000);
}
