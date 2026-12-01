-- Daily broker account value, for the comparison against the MSCI World
-- Islamic ETF (ISWD). One row per London date; the last write of the day
-- (after the US close) stands as that day's close.
CREATE TABLE IF NOT EXISTS account_snapshots (
  day          date PRIMARY KEY,
  total_value  numeric NOT NULL,
  cash         numeric,
  invested     numeric,
  currency     text NOT NULL DEFAULT 'GBP',
  recorded_at  timestamptz NOT NULL DEFAULT now()
);
