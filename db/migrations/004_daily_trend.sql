-- Strategies without a stop (the daily trend rule) store sl = NULL; the
-- whole position counts as the risk amount.
ALTER TABLE paper_trades ALTER COLUMN sl DROP NOT NULL;

CREATE INDEX IF NOT EXISTS paper_trades_strategy_open
  ON paper_trades (strategy) WHERE is_closed = false;

-- One row per strategy per trading day, so a restart can't run a day twice.
CREATE TABLE IF NOT EXISTS strategy_runs (
  strategy text NOT NULL,
  run_date date NOT NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  status text NOT NULL DEFAULT 'running'
    CHECK (status IN ('running', 'done', 'failed', 'skipped')),
  summary jsonb,
  attempts integer NOT NULL DEFAULT 1,
  PRIMARY KEY (strategy, run_date)
);
