-- Up Migration

CREATE TABLE indexer_cursor (
  id            SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  cursor        TEXT NOT NULL,
  ledger        BIGINT NOT NULL,
  caught_up_at  TIMESTAMPTZ               -- last time nothing newer was left (D-17)
);

CREATE TABLE chain_events (
  event_id     TEXT PRIMARY KEY,          -- RPC event id: the idempotency key
  contract_id  TEXT NOT NULL,
  name         TEXT NOT NULL,
  ledger       BIGINT NOT NULL,
  tx_hash      TEXT NOT NULL,
  data         JSONB NOT NULL,            -- decoded; i128 as strings
  closed_at    TIMESTAMPTZ NOT NULL
);

CREATE TABLE positions (
  id            TEXT PRIMARY KEY,         -- 64 hex characters
  trader        TEXT NOT NULL,
  asset         TEXT NOT NULL CHECK (asset IN ('XLM','BTC','ETH')),
  direction     TEXT NOT NULL CHECK (direction IN ('long','short')),
  collateral    NUMERIC(39,0) NOT NULL,
  leverage      SMALLINT NOT NULL,
  notional      NUMERIC(39,0) NOT NULL,
  quantity      NUMERIC(39,0) NOT NULL,
  entry_price   NUMERIC(39,0) NOT NULL,
  take_profit   NUMERIC(39,0),
  stop_loss     NUMERIC(39,0),
  status        TEXT NOT NULL CHECK (status IN ('open','closed','liquidated')),
  close_reason  TEXT CHECK (close_reason IN ('manual','take_profit','stop_loss','liquidation')),
  close_price   NUMERIC(39,0),
  pnl           NUMERIC(39,0),
  payout        NUMERIC(39,0),
  opened_at     TIMESTAMPTZ NOT NULL,
  closed_at     TIMESTAMPTZ,
  CHECK ((status = 'open') = (close_reason IS NULL)),
  CHECK ((status = 'liquidated') = (close_reason IS NOT DISTINCT FROM 'liquidation'))
);
CREATE INDEX positions_trader ON positions (trader, opened_at DESC, id DESC);
CREATE INDEX positions_open ON positions (asset) WHERE status = 'open';

CREATE TABLE orders (
  id           BIGINT PRIMARY KEY,
  trader       TEXT NOT NULL,
  asset        TEXT NOT NULL CHECK (asset IN ('XLM','BTC','ETH')),
  direction    TEXT NOT NULL CHECK (direction IN ('long','short')),
  collateral   NUMERIC(39,0) NOT NULL,
  open_fee     NUMERIC(39,0) NOT NULL,
  leverage     SMALLINT NOT NULL,
  limit_price  NUMERIC(39,0) NOT NULL,
  status       TEXT NOT NULL CHECK (status IN ('pending','executed','cancelled')),
  position_id  TEXT REFERENCES positions (id),
  placed_at    TIMESTAMPTZ NOT NULL,
  updated_at   TIMESTAMPTZ NOT NULL,
  CHECK ((status = 'executed') = (position_id IS NOT NULL))
);
CREATE INDEX orders_trader ON orders (trader, placed_at DESC, id DESC);
CREATE INDEX orders_pending ON orders (asset) WHERE status = 'pending';

CREATE TABLE keeper_attempts (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  action      TEXT NOT NULL CHECK (action IN ('liquidate','execute_limit','execute_tp_sl')),
  target_id   TEXT NOT NULL,
  outcome     TEXT NOT NULL CHECK (outcome IN ('success','failed')),
  tx_hash     TEXT,
  error       TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX keeper_attempts_target ON keeper_attempts (action, target_id, created_at DESC);

CREATE TABLE keeper_heartbeat (
  id        SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  last_run  TIMESTAMPTZ NOT NULL
);

-- Down Migration

DROP TABLE keeper_heartbeat, keeper_attempts, orders, positions, chain_events, indexer_cursor;
