-- Kronos shadow forecasts: logged and scored, never read by the engine.
CREATE TABLE IF NOT EXISTS kronos_forecasts (
  id bigserial PRIMARY KEY,
  symbol text NOT NULL,
  timeframe text NOT NULL,
  model text NOT NULL,
  base_ts timestamptz NOT NULL,
  target_ts timestamptz NOT NULL,
  horizon_bars integer NOT NULL CHECK (horizon_bars > 0),
  base_close double precision NOT NULL,
  mean_close double precision NOT NULL,
  q10 double precision NOT NULL,
  q50 double precision NOT NULL,
  q90 double precision NOT NULL,
  prob_up double precision NOT NULL CHECK (prob_up BETWEEN 0 AND 1),
  expected_return_bps double precision NOT NULL,
  pred_vol_ann double precision,
  samples integer NOT NULL,
  latency_ms double precision,
  created_at timestamptz NOT NULL DEFAULT now(),
  actual_close double precision,
  actual_return_bps double precision,
  resolved_at timestamptz,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'resolved', 'expired')),
  UNIQUE (symbol, timeframe, base_ts, horizon_bars)
);

CREATE INDEX IF NOT EXISTS kronos_forecasts_pending
  ON kronos_forecasts (symbol, target_ts) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS kronos_forecasts_recent
  ON kronos_forecasts (created_at DESC);
