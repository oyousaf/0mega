"""
AAOIFI Shari'ah Standard No. 21 financial ratios from Yahoo Finance.

Called by scripts/screen.ts, which writes [{"symbol", "yahoo"}] to stdin.
Prints {symbol: {...ratios}} as JSON on stdout; progress goes to stderr.

  debtPct      interest-bearing debt (leases excluded where reported) / market cap
  cashPct      cash + short-term investments + debt securities / market cap
  interestPct  interest income / revenue (proxy for non-permissible income)
"""

import json
import sys
import time

import yfinance as yf

fx_cache: dict[tuple[str, str], float] = {}


def fx(src: str, dst: str) -> float:
    if src == dst:
        return 1.0
    if (src, dst) not in fx_cache:
        hist = yf.Ticker(f"{src}{dst}=X").history(period="5d")
        fx_cache[(src, dst)] = float(hist["Close"].iloc[-1])
    return fx_cache[(src, dst)]


def first(df, *rows):
    if df is None or df.empty:
        return None
    for row in rows:
        if row in df.index:
            values = df.loc[row].dropna()
            if len(values):
                return float(values.iloc[0])
    return None


def pct(a, b):
    return round(a / b * 100, 1) if a is not None and b else None


def screen(yahoo: str) -> dict:
    t = yf.Ticker(yahoo)
    info = t.info
    bs = t.quarterly_balance_sheet
    if bs is None or bs.empty:
        bs = t.balance_sheet
    inc = t.income_stmt

    price_ccy = info.get("currency")
    fin_ccy = info.get("financialCurrency") or price_ccy
    mcap = info.get("marketCap")
    # LSE lines quote in pence, but Yahoo's market cap is already in pounds.
    mcap_ccy = "GBP" if price_ccy in ("GBp", "GBX") else price_ccy
    mcap_fin = mcap * fx(mcap_ccy, fin_ccy) if mcap else None

    total_debt = first(bs, "Total Debt")
    leases = first(bs, "Capital Lease Obligations") or 0.0
    debt = total_debt - leases if total_debt is not None else None
    # Debt-free companies (e.g. Arista) report no debt rows at all.
    if debt is None and bs is not None and not bs.empty and first(bs, "Long Term Debt", "Current Debt") is None:
        debt = 0.0
    cash = first(bs, "Cash Cash Equivalents And Short Term Investments", "Cash And Cash Equivalents")
    securities = first(bs, "Available For Sale Securities", "Investmentin Financial Assets", "Held To Maturity Securities") or 0.0
    revenue = first(inc, "Total Revenue", "Operating Revenue")
    interest = first(inc, "Interest Income", "Interest Income Non Operating")

    return {
        "yahoo": yahoo,
        "balanceSheetDate": str(bs.columns[0].date()) if bs is not None and not bs.empty else None,
        "marketCapBn": round(mcap_fin / 1e9, 1) if mcap_fin else None,
        "currency": fin_ccy,
        "debtPct": pct(debt, mcap_fin),
        "cashPct": pct((cash or 0) + securities, mcap_fin) if cash is not None else None,
        "interestPct": pct(interest, revenue),
    }


def main() -> None:
    lines = json.load(sys.stdin)
    out = {}
    for line in lines:
        try:
            out[line["symbol"]] = screen(line["yahoo"])
        except Exception as exc:  # one bad ticker must not sink the run
            out[line["symbol"]] = {"yahoo": line["yahoo"], "error": str(exc)[:200]}
        print(line["symbol"], out[line["symbol"]], file=sys.stderr)
        time.sleep(0.4)
    json.dump(out, sys.stdout)


if __name__ == "__main__":
    main()
