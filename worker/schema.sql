-- Sibilla database (Cloudflare D1)
CREATE TABLE IF NOT EXISTS markets (
  market_id    TEXT PRIMARY KEY,   -- keccak256("hip4:<outcome>")
  outcome      INTEGER NOT NULL,   -- HIP-4 outcome id
  question     TEXT NOT NULL,
  close_time   INTEGER NOT NULL,   -- unix seconds
  status       TEXT NOT NULL,      -- new | open | proposed | final
  yes_fraction INTEGER,            -- 0..1000000 once known
  proposed_at  INTEGER,
  tx           TEXT,
  updated_at   INTEGER
);
CREATE INDEX IF NOT EXISTS markets_status ON markets (status, close_time);

-- Extra facts about stock markets only; crypto markets have no row here.
CREATE TABLE IF NOT EXISTS market_info (
  market_id  TEXT PRIMARY KEY,
  kind       TEXT NOT NULL,       -- stock
  underlying TEXT NOT NULL,       -- NVDA, SP500, ...
  level      TEXT NOT NULL        -- the price in the question, as HIP-4 wrote it
);

CREATE TABLE IF NOT EXISTS meta (
  k TEXT PRIMARY KEY,
  v TEXT
);

-- ---------------------------------------------------------------- terminal
CREATE TABLE IF NOT EXISTS api_keys (
  key_hash   TEXT PRIMARY KEY,   -- sha256 of the key; the key itself is shown once
  owner      TEXT NOT NULL,      -- wallet address that signed for it (lowercase)
  label      TEXT,
  created_at INTEGER NOT NULL,
  revoked    INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS api_keys_owner ON api_keys (owner);

CREATE TABLE IF NOT EXISTS memory (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  owner      TEXT NOT NULL,
  text       TEXT NOT NULL,
  tags       TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS memory_owner ON memory (owner, created_at);

CREATE TABLE IF NOT EXISTS docs (
  owner      TEXT NOT NULL,
  name       TEXT NOT NULL,
  version    INTEGER NOT NULL,
  body       TEXT NOT NULL,
  source     TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (owner, name, version)
);

CREATE TABLE IF NOT EXISTS agents (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  owner      TEXT NOT NULL,
  goal       TEXT NOT NULL,
  kind       TEXT NOT NULL,      -- alert | watch | brief
  params     TEXT NOT NULL DEFAULT '{}',
  schedule   TEXT NOT NULL,      -- hourly | daily
  status     TEXT NOT NULL DEFAULT 'active',
  last_run   INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS agents_owner ON agents (owner);

CREATE TABLE IF NOT EXISTS agent_notes (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id   INTEGER NOT NULL,
  owner      TEXT NOT NULL,
  text       TEXT NOT NULL,
  by         TEXT NOT NULL,      -- agent | user
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_notes_agent ON agent_notes (agent_id, created_at);

CREATE TABLE IF NOT EXISTS snapshots (
  market_id TEXT NOT NULL,
  t         INTEGER NOT NULL,    -- unix seconds, rounded to the hour
  mid       INTEGER NOT NULL,
  PRIMARY KEY (market_id, t)
);

-- Vault and parlay events copied from the chain by the keeper, so the website does not have to
-- scan the whole chain (public RPCs cap eth_getLogs at 100,000 blocks; mainnet makes ~300,000 a day).
CREATE TABLE IF NOT EXISTS chain_events (
  tx        TEXT NOT NULL,
  log_index INTEGER NOT NULL,
  block     INTEGER NOT NULL,
  ts        INTEGER,              -- block time, unix seconds
  name      TEXT NOT NULL,        -- VaultDeposit, VaultWithdraw, TeamFeesClaimed, ParlayOpened
  account   TEXT,                 -- lowercased: from / to / parlay owner
  amount    TEXT,                 -- base units, as a decimal string
  parlay_id TEXT,
  PRIMARY KEY (tx, log_index)
);
CREATE INDEX IF NOT EXISTS chain_events_name ON chain_events (name, block);
CREATE INDEX IF NOT EXISTS chain_events_account ON chain_events (account, name);
