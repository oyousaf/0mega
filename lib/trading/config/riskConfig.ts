export const RISK_CONFIG = {
  // Starting balance in GBP; match the broker account (Trading 212 Practice
  // opens with £5,000).
  initialEquity: Number(process.env.OMEGA_INITIAL_EQUITY) > 0 ? Number(process.env.OMEGA_INITIAL_EQUITY) : 10_000,
  riskPerTrade: 0.005,
  maxDailyLossPct: 0.03,
  maxTradesPerDay: 25,
  maxConsecutiveLosses: 3,
  cooldownMinutes: 10,
} as const;
