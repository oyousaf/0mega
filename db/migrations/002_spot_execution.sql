-- Whitelisted spot instruments use 1–5 letter symbols (V, MA, AZN, SGLN),
-- which the original 6–12 character check rejected.
ALTER TABLE paper_trades DROP CONSTRAINT IF EXISTS paper_trades_symbol_check;
ALTER TABLE paper_trades
  ADD CONSTRAINT paper_trades_symbol_check CHECK (symbol ~ '^[A-Z0-9]{1,12}$');

-- Which market and which execution adapter each trade went through.
ALTER TABLE paper_trades
  ADD COLUMN IF NOT EXISTS market text NOT NULL DEFAULT 'forex'
    CHECK (market IN ('forex', 'equity', 'crypto')),
  ADD COLUMN IF NOT EXISTS broker text NOT NULL DEFAULT 'paper';

CREATE INDEX IF NOT EXISTS paper_trades_market_open
  ON paper_trades (market) WHERE is_closed = false;
