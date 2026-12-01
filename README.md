# 𝛀mega

🧠 Escaping the Matrix — one trade at a time.

**Ωmega** is a **halaal-first automated trading research system** focused on  
**execution truth, safety, and auditability** over speed, scale, or optimisation.

This repository contains a **personal research system**.  
🚫 Live trading is intentionally disabled.

---

## 🔍 Overview

Ωmega is designed around **deterministic execution** and **strict risk control**.  
Signals are inputs. **Executions are the source of truth.**

The system prioritises:

- 🧭 Correctness over performance
- 🛡️ Safety over automation
- 🔎 Transparency over abstraction
- ☪️ Halaal compliance by design

---

## ⚙️ Core Features

- 🧮 Deterministic execution engine
- 🔌 Broker-agnostic architecture
- 🧪 Paper trading broker (single authority)
- 📐 Risk-based position sizing
- ⛔ Daily loss & consecutive-loss guards
- 🎯 SL / TP enforcement
- 📉 Conservative spread-aware paper execution modelling
- 🔁 Deterministic backtesting & forward testing
- 📊 Analytics & performance review dashboard
- 🧾 Fully auditable trade & execution state

---

## 🧰 Technology Stack

### 🎨 Frontend

- ⚛️ React 19
- ▲ Next.js 16 (App Router)
- 🟦 TypeScript
- 💨 Tailwind CSS 4
- 🧊 React Three Fiber (3D equity, allocation and momentum surfaces)
- 🧩 MUI
- 🎬 Motion
- 📈 Recharts

### 🛠️ Backend

- ▲ Next.js API Routes
- ⚙️ Server Actions
- 🐘 Self-hosted PostgreSQL
- 🧠 Typed execution engine

The public dashboard may run on both Vercel and the VPS. In production, set
`OMEGA_API_ORIGIN` on Vercel to the HTTPS origin of the VPS so both frontends
use the single VPS API and trading engine. Leave it unset on the VPS so API
requests stay local.

---

## 📈 What the engine trades

**Current mode (from 30 November 2026): Trend 200, daily, US whitelist.**
Every enabled US stock on the halaal whitelist is bought on a close more
than 2% above its 200-day average and sold on a close more than 2% below
it (`lib/strategies/trend200.ts`; `OMEGA_TREND_BAND_PCT`, 0 for the plain
rule). The band stops stocks that hug the line being bought and sold every
few days: in `npm run trend-buffer` it cut whipsaws from 533 to 91 since
2019 and beat both the plain rule and holding the SPUS and HLAL Shariah
funds in every window tested. It runs once per New York trading day at
09:40 (14:40 UK in winter) through Trading 212, each position sized at
account value / universe size, with no stops and no leverage. Runs are
logged in `strategy_runs` (one per day, failed runs retried at least
5 minutes apart, up to six times). `OMEGA_DAILY_TREND=false` stops it.

A second leg runs the same rule on 18 London and European lines (UK
stocks, SGLN gold, Xetra, Euronext Paris/Amsterdam and SIX) at 08:10 UK,
with daily closes from EODHD (`EODHD_API_KEY`). The free tier allows 20
calls a day and a year of history, so closes are cached in `data/eodhd/`,
topped up at 22:30 UK each weekday (one call per line that's behind), and
calls are counted against a hard daily budget (`EODHD_DAILY_CALLS`). This
leg has not been backtested (a year of data isn't enough).
`OMEGA_DAILY_TREND_EU=false` stops it. Both legs share the account: each
position is account value / the number of enabled lines. UK share purchases are booked with 0.5%
stamp duty; EUR and CHF lines with 0.15% FX each way.

The 5-minute strategy described below no longer opens trades
(`OMEGA_INTRADAY_ENTRIES=true` re-enables it): its backtest lost money
before and after costs. Its loop still runs for Kronos shadow forecasts.
Crypto is paused (`OMEGA_CRYPTO_ENABLED=false`) until the stock run has
been clean for a few weeks. Whitelist entries that are disabled can still
be sold, never bought.

### 5-minute strategy (retired from trading)

Halaal spot equities and spot crypto, long only, no leverage. Forex and spot-gold CFDs
were dropped in November 2026: as retail brokers offer them (leveraged,
overnight swap interest, no hand-to-hand settlement) they fail AAOIFI
Shari'ah Standard No. 1.

- **Universe:** 15 liquid, whitelisted US large caps
  (`lib/trading/config/symbolConfig.ts`), narrowed with `OMEGA_SYMBOLS`.
- **Bars:** 5-minute regular-session bars from Alpaca's free IEX feed, one
  batched request for the whole universe. Alpaca supplies data only.
- **Entries:** the break-of-structure retest strategy, long setups only,
  09:45–15:45 New York (14:45–20:45 UK in winter). Short setups are logged
  and skipped.
- **Sizing:** 0.5% of equity at risk per trade, capped by available cash and
  20% of equity per position. P&L and risk are booked in GBP.
- **Crypto:** BTC, ETH and SOL on 5-minute Binance bars, 24/7, through the
  Binance spot adapter (testnet by default). Off until
  `OMEGA_CRYPTO_ENABLED=true`: scholarly opinion on crypto is divided and
  AAOIFI has no standard for it, so turning it on records that you've
  taken a ruling. Positions are capped at 15% of equity.

Every symbol the engine trades must be configured, on the halaal whitelist
and enabled; anything else is dropped at start-up, and the guardrails
reject it again at order time.

### Costs and backtesting

Entries are skipped when the stop is closer than 3× the round-trip cost
(`OMEGA_MIN_STOP_COST_MULTIPLE`). Costs per side: 0.15% currency
conversion for US shares bought from a GBP Trading 212 account
(`OMEGA_EQUITY_FEE_BPS`) and 0.10% Binance taker fee
(`OMEGA_CRYPTO_FEE_BPS`), plus the modelled spread. Realised P&L is booked
net of these fees. Daily entry caps are per market (15 equity, 10 crypto;
`OMEGA_MAX_TRADES_EQUITY`, `OMEGA_MAX_TRADES_CRYPTO`) so 24/7 crypto can't
use up the stock allowance.

`npm run backtest` replays historical 5-minute bars through the same entry
decision (`lib/strategies/entryDecision.ts`), exit rule and risk gate the
engine uses, with and without the cost filter. Options: `--days 730`,
`--symbols NVDA,BTC`, `--usd-gbp 0.79`. Bars are cached in `data/backtest/`.

## 🔌 Execution Layer

Market data and order execution are separate. Price loops read quotes and
candles from `lib/marketData` and `lib/prices`; orders only go through
`lib/execution`, so a slow or rate-limited broker can't stall the loop.

```
engine ─▶ executionHelpers ─▶ router ─▶ GuardedAdapter ─▶ PaperAdapter
                                                      └─▶ Trading212Adapter
```

- **Router** (`lib/execution/router.ts`): `OMEGA_BROKER=trading212` sends
  whitelisted instruments to Trading 212; everything else stays on paper.
- **Guardrails** (`lib/execution/guardrails.ts`) wrap every adapter: whitelist
  only, 1× spot (no leverage or margin), regular session only, settled cash
  checked before buys, and sells capped at long holdings minus pending sells.
- **Trading 212** (`lib/execution/adapters/trading212`): Paper Trading API
  with HTTP Basic auth, a per-endpoint queue driven by the
  `x-ratelimit-*` headers, and an instrument resolver that maps whitelist
  ISINs to exact Trading 212 tickers from `/equity/metadata/instruments`.
- **Whitelist** (`lib/compliance/halaalWhitelist.ts`): AAOIFI-screened US, UK,
  EU equities, Islamic ETFs and physically backed gold ETCs (SGLN, IGLN).
  Spot crypto entries stay disabled until a spot crypto adapter exists.
- **Purification** (`lib/compliance/purification.ts`): dividends are pulled
  from Trading 212 every 6 hours and appended to
  `data/purification/dividends.csv` with the amount owed to charity.

### Environment

| Variable | Purpose |
| --- | --- |
| `T212_API_KEY`, `T212_API_SECRET` | Trading 212 key pair (scopes: account, metadata, portfolio, orders:read, orders:execute, history:dividends) |
| `OMEGA_BROKER` | `paper` (default) or `trading212` |
| `T212_ENV` + `OMEGA_LIVE_TRADING` | Live needs both `live` and `true`; otherwise demo |
| `OMEGA_PURIFICATION_PCT` | Default purification percentage (5); interest is always 100% |
| `OMEGA_CASH_BUFFER_PCT` | Headroom kept above order cost on buys (1) |
| `OMEGA_FOREX_SANDBOX` | `true` lets simulated forex bypass the whitelist (off; the engine no longer trades forex) |
| `OMEGA_SYMBOLS` | Comma-separated subset of the engine universe (default: every enabled symbol) |
| `OMEGA_CRYPTO_ENABLED` | `true` enables the whitelisted coins (BTC, ETH, SOL, ADA, XRP); off by default |
| `BINANCE_TESTNET_API_KEY`, `BINANCE_TESTNET_API_SECRET` | Binance spot testnet HMAC keys (testnet.binance.vision) |
| `BINANCE_TESTNET` + `OMEGA_LIVE_TRADING` | Live Binance needs `false` and `true` plus `BINANCE_LIVE_*` keys; otherwise testnet |
| `ALPACA_DATA_KEY`, `ALPACA_DATA_SECRET` | Alpaca market-data keys for US 5-minute bars (falls back to `ALPACA_PAPER_*`); data only, no orders |
| `OMEGA_FETCH_EVERY_MINUTES`, `OMEGA_CANDLE_SETTLE_MS` | Engine fetch cadence (1) and post-minute settle delay (3000) |
| `TWELVE_DATA_CREDITS_PER_MIN` | Twelve Data plan limit (8); the engine keeps 3 in reserve |
| `OMEGA_DATA_DIR` | Runtime cache and CSV directory (`./data`) |

Run `npm run db:migrate` after pulling: `002_spot_execution.sql` allows
short equity symbols and records each trade's market and broker, and
`003_kronos_shadow.sql` adds the shadow forecast log.

### Kronos (shadow mode)

[Kronos](https://github.com/shiyu-coder/Kronos) is an open-source (MIT)
forecasting model pre-trained on price candles. Omega runs it **in shadow
only**: on every 15th completed bar the engine sends its candles to a local
Python sidecar, stores the forecast in `kronos_forecasts`, and scores it once
the target bar prints. No signal, risk or execution code reads these rows, so
the forward test stays frozen.

The dashboard's Kronos tile reports direction hit rate (with a z-score against
a coin flip), Brier score, error against a no-change forecast, and 80% band
coverage. Treat anything under ~200 scored forecasts, or |z| < 2, as noise.

Sidecar setup on the VPS (CPU is enough for Kronos-small):

```bash
cd kronos && ./setup.sh                   # pinned upstream checkout + venv
.venv/bin/python server.py                # or install kronos-shadow.service
```

| Variable | Purpose |
| --- | --- |
| `KRONOS_URL` | Sidecar address, e.g. `http://127.0.0.1:8765`; unset turns shadow mode off |
| `KRONOS_TOKEN` | Optional bearer token, matching the sidecar's `KRONOS_TOKEN` |
| `KRONOS_HORIZON_BARS` / `KRONOS_EVERY_N_BARS` | Forecast horizon (15) and cadence (same as the horizon, so forecasts don't overlap) |
| `KRONOS_SAMPLES` | Sampled paths per forecast (8); P(up) and the band come from these |
| `KRONOS_LOOKBACK`, `KRONOS_TIMEOUT_MS` | Context bars (250) and request timeout (180000) |

Sidecar settings: `KRONOS_MODEL` (`NeoQuasar/Kronos-small`), `KRONOS_HOST`,
`KRONOS_PORT`, `KRONOS_THREADS`, `KRONOS_DEVICE`. One 250-bar, 8-path
forecast took about 13 s on a 16-thread desktop CPU; budget a minute or more
on a 2-vCPU VPS.

---

## 🏗️ Architecture Principles

- 🧩 Execution-first data model
- 📌 Trades & executions as source of truth
- 🔁 Idempotent engine ticks
- 🔄 Backtest, forward & live symmetry
- 🛡️ Risk & halaal rules enforced at engine level
- 🚫 No hidden leverage or interest-based instruments

---

## 📊 Analytics

- 📈 Equity curve
- 📉 Drawdown tracking
- 🎯 Win rate
- ⚖️ Profit factor
- 📐 Expectancy
- 📊 R-multiple distribution
- 🗓️ Daily PnL analysis
- 🧠 Strategy & symbol breakdown
- 🌍 Market breakdown (crypto / forex / equities)
- ☪️ Halaal compliance tracking

Analytics are used for **validation and decision-making**, not optimisation.

---

## 🚦 Current Status

- 🧪 Paper trading only (simulated, or Trading 212 Paper Trading)
- 🔄 Forward testing in progress
- 🔒 Logic frozen during evaluation windows
- 🚫 Live broker connectivity gated behind two explicit flags
- ⏳ Fresh forward-test dataset begins after the VPS PostgreSQL cutover

---

## 🛣️ Roadmap (Personal Use)

- 🔁 Continuous local automation loop
- 🎯 Automatic entry scanning
- ⏱️ Trade expiry handling
- 📸 Daily performance snapshots
- 🧪 Extended risk diagnostics

---

## ⚠️ Disclaimer

Ωmega is a **personal research and trading system**.

- ❌ Not financial advice
- ❌ Not a commercial product
- ❌ Live trading disabled until all safety, risk, and halaal layers are fully verified

Built with patience, discipline, and respect for first principles.
