import { NextResponse } from "next/server";
import { pool } from "@/lib/db";
import { RISK_CONFIG } from "@/lib/trading/config/riskConfig";
import { getWhitelistEntry } from "@/lib/compliance/halaalWhitelist";
import { lineFeeBps } from "@/lib/market/tradingCosts";
import { convert } from "@/lib/marketData/fx";
import { primaryAdapter } from "@/lib/execution/router";

/** The broker's own figures (Trading 212), in GBP; null for the simulator or on error */
async function liveAccount() {
  try {
    const adapter = primaryAdapter();
    if (adapter.capabilities.simulated) return null;
    const a = await adapter.getAccount();
    const toGbp = (v: number) => (a.currency === "GBP" ? v : convert(v, a.currency, "GBP"));
    return {
      broker: adapter.id,
      totalValue: await toGbp(a.totalValue),
      cash: await toGbp(a.cashAvailable),
      invested: await toGbp(a.investedValue),
      unrealisedPl: await toGbp(a.unrealisedPl),
    };
  } catch (err) {
    console.warn("[DASHBOARD_LIVE_ACCOUNT_FAILED]", err instanceof Error ? err.message : err);
    return null;
  }
}

/** Modelled fees (stamp duty, FX, crypto taker) on closed trades, in GBP */
async function feesPaidGbp() {
  const { rows } = await pool.query<{ symbol: string; side: "BUY" | "SELL"; entry_price: string; exit_price: string; qty: string }>(
    `SELECT symbol, side, entry_price, exit_price, qty FROM paper_trades WHERE is_closed = true`,
  );
  let total = 0;
  for (const r of rows) {
    const line = getWhitelistEntry(r.symbol);
    if (!line) continue;
    const qty = Number(r.qty);
    const close = r.side === "BUY" ? "SELL" : "BUY";
    const local =
      (Number(r.entry_price) * qty * lineFeeBps(line, r.side) + Number(r.exit_price) * qty * lineFeeBps(line, close)) /
      10_000;
    total += line.exchange.currency === "GBP" ? local : await convert(local, line.exchange.currency, "GBP").catch(() => 0);
  }
  return total;
}

export async function GET() {
  try {
    const now = new Date();

    const startToday = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
    );

    const startWeek = new Date(startToday);
    startWeek.setUTCDate(startWeek.getUTCDate() - 7);

    const startMonth = new Date(startToday);
    startMonth.setUTCMonth(startMonth.getUTCMonth() - 1);

    /* ----------------------------------
       AUTOMATION + OPEN TRADES
    ---------------------------------- */

    const [automationRes, openTradesRes, eventRes] = await Promise.all([
      pool.query(`
        SELECT enabled
        FROM automation_state
        LIMIT 1
      `),

      pool.query(`
        SELECT
          id AS trade_id,
          symbol,
          side,
          qty,
          entry_price,
          sl,
          tp1,
          rr,
          opened_at
        FROM paper_trades
        WHERE is_closed = false
        ORDER BY opened_at DESC
      `),

      pool.query(`
        SELECT
          id,
          currency,
          title,
          impact,
          starts_at,
          ends_at,
          NOW() BETWEEN starts_at - INTERVAL '15 minutes'
                    AND ends_at + INTERVAL '15 minutes' AS is_active
        FROM market_events
        WHERE enabled = true
          AND impact = 'HIGH'
          AND ends_at >= NOW() - INTERVAL '15 minutes'
        ORDER BY starts_at ASC
        LIMIT 5
      `),
    ]);

    const automationEnabled = Boolean(automationRes.rows?.[0]?.enabled);

    const openTrades = openTradesRes.rows;

    /* ----------------------------------
       METRICS + PNL SUMMARY
    ---------------------------------- */

    const metricsRes = await pool.query(
      `
      SELECT

        COUNT(*) FILTER (WHERE realised_pl > 0)::float /
        NULLIF(COUNT(*),0) * 100 AS win_rate,

        COUNT(*) AS closed_trades,
        COALESCE(SUM(realised_pl), 0) AS net_realised,
        AVG(EXTRACT(EPOCH FROM (closed_at - opened_at)) / 86400) AS avg_hold_days,
        AVG(realised_pl) AS avg_pl,
        AVG(realised_pl) FILTER (WHERE realised_pl > 0) AS avg_win,
        AVG(realised_pl) FILTER (WHERE realised_pl < 0) AS avg_loss,
        -- Return on the money put into each position (entry × qty, GBP).
        AVG(realised_pl / NULLIF(risk_amount, 0)) FILTER (WHERE sl IS NULL) * 100 AS avg_return_pct,

        SUM(CASE WHEN realised_pl > 0 THEN realised_pl END) /
        NULLIF(ABS(SUM(CASE WHEN realised_pl < 0 THEN realised_pl END)),0)
        AS profit_factor,

        COALESCE(SUM(CASE WHEN closed_at >= $1 THEN realised_pl END),0)
        AS pnl_daily,

        COALESCE(SUM(CASE WHEN closed_at >= $2 THEN realised_pl END),0)
        AS pnl_weekly,

        COALESCE(SUM(CASE WHEN closed_at >= $3 THEN realised_pl END),0)
        AS pnl_monthly

      FROM paper_trades
      WHERE is_closed = true
      `,
      [startToday, startWeek, startMonth],
    );

    const m = metricsRes.rows?.[0] ?? {};

    const metrics = {
      winRate: Number(m.win_rate ?? 0).toFixed(1),
      profitFactor: Number(m.profit_factor ?? 0).toFixed(2),
      closedTrades: Number(m.closed_trades ?? 0),
      netRealised: Number(m.net_realised ?? 0),
      netRealisedPct: (Number(m.net_realised ?? 0) / RISK_CONFIG.initialEquity) * 100,
      avgHoldDays: m.avg_hold_days === null || m.avg_hold_days === undefined ? null : Number(m.avg_hold_days),
      feesPaid: Number(m.closed_trades ?? 0) > 0 ? await feesPaidGbp() : 0,
      avgPl: Number(m.avg_pl ?? 0),
      avgWin: m.avg_win === null || m.avg_win === undefined ? null : Number(m.avg_win),
      avgLoss: m.avg_loss === null || m.avg_loss === undefined ? null : Number(m.avg_loss),
      avgReturnPct: m.avg_return_pct === null || m.avg_return_pct === undefined ? null : Number(m.avg_return_pct),
    };

    const pnlSummary = {
      daily: Number(m.pnl_daily ?? 0),
      weekly: Number(m.pnl_weekly ?? 0),
      monthly: Number(m.pnl_monthly ?? 0),
    };

    /* ----------------------------------
       TRADE HISTORY + EQUITY CURVE
    ---------------------------------- */

    const [historyRes, equityRes, tradesTodayRes] = await Promise.all([
      pool.query(`
        SELECT *
        FROM paper_trades
        WHERE is_closed = true
        ORDER BY closed_at DESC
        LIMIT 20
      `),

      pool.query(`
        WITH points AS (
          SELECT
            closed_at,
            $1::numeric + SUM(realised_pl) OVER (
              ORDER BY closed_at, id
              ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
            ) AS equity
          FROM paper_trades
          WHERE is_closed = true
        ), curve AS (
          SELECT
            closed_at,
            equity,
            MAX(equity) OVER (
              ORDER BY closed_at
              ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
            ) AS peak_equity
          FROM points
        )
        SELECT
          closed_at,
          equity,
          ((equity - peak_equity) / NULLIF(peak_equity, 0)) * 100 AS drawdown
        FROM curve
        ORDER BY closed_at ASC
        LIMIT 500
      `, [RISK_CONFIG.initialEquity]),

      pool.query(
        `
        SELECT
          COUNT(*) FILTER (WHERE opened_at >= $1)::int AS c,
          COUNT(*) FILTER (WHERE is_closed AND closed_at >= $1)::int AS closed
        FROM paper_trades
        WHERE opened_at >= $1 OR closed_at >= $1
        `,
        [startToday],
      ),
    ]);

    const tradeHistory = historyRes.rows;
    // pg returns numeric as strings; charts filter on typeof number.
    const equityCurve = equityRes.rows.map((r) => ({
      closed_at: r.closed_at,
      equity: Number(r.equity),
      drawdown: Number(r.drawdown ?? 0),
    }));

    const tradesToday = Number(tradesTodayRes.rows?.[0]?.c ?? 0);
    const closedToday = Number(tradesTodayRes.rows?.[0]?.closed ?? 0);

    /* ----------------------------------
       ACCOUNT BALANCE
    ---------------------------------- */

    // Realised balance: starting balance plus closed-trade P&L (what the
    // equity curve plots). The live value comes from the broker and also
    // counts open positions at today's prices.
    const balance =
      equityCurve.length > 0
        ? Number(equityCurve[equityCurve.length - 1].equity)
        : RISK_CONFIG.initialEquity;
    const live = await liveAccount();

    /* ----------------------------------
       RESPONSE
    ---------------------------------- */

    return NextResponse.json({
      engine: {
        running: Boolean(globalThis.__OMEGA_ENGINE_RUNNING__),
        tradingAllowed: automationEnabled,
        openTrades: openTrades.length,
        tradesToday,
        closedToday,
        maxTradesPerDay: RISK_CONFIG.maxTradesPerDay,
        pnlToday: pnlSummary.daily,
        lossUsedPct: Math.min(
          100,
          Math.max(
            0,
            (-pnlSummary.daily /
              (RISK_CONFIG.initialEquity * RISK_CONFIG.maxDailyLossPct)) *
              100,
          ),
        ),
        lastTick: now.toISOString(),
      },

      automation: {
        enabled: automationEnabled,
      },

      metrics,
      openTrades,
      tradeHistory,
      pnlSummary,

      account: {
        balance,
        live,
      },

      equityCurve,
      marketEvents: eventRes.rows,
    });
  } catch (err) {
    console.error("Dashboard route failed", err);

    return NextResponse.json({ error: "dashboard_failed" }, { status: 500 });
  }
}
