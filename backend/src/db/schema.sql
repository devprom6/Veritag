-- Veritag PostgreSQL Schema
-- Idempotent migration script matching Soroban Registry state, Passkey wallets, and event history

CREATE TABLE IF NOT EXISTS brands (
  address TEXT PRIMARY KEY,
  admin TEXT NOT NULL,
  domain TEXT NOT NULL,
  verified BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS service_centers (
  brand TEXT NOT NULL REFERENCES brands(address) ON DELETE CASCADE,
  service_center TEXT NOT NULL,
  authorized BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (brand, service_center)
);

CREATE TABLE IF NOT EXISTS batches (
  brand TEXT NOT NULL REFERENCES brands(address) ON DELETE CASCADE,
  batch_id TEXT NOT NULL,
  merkle_root TEXT NOT NULL,
  warranty_months INTEGER NOT NULL,
  product_meta_hash TEXT NOT NULL,
  unit_count BIGINT NOT NULL,
  recalled BOOLEAN NOT NULL DEFAULT FALSE,
  recall_reason_hash TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (brand, batch_id)
);

CREATE INDEX IF NOT EXISTS idx_batches_brand_created_at ON batches(brand, created_at DESC);

CREATE TABLE IF NOT EXISTS batch_units (
  unit_id TEXT PRIMARY KEY,
  brand TEXT NOT NULL,
  batch_id TEXT NOT NULL,
  serial TEXT NOT NULL,
  serial_hash TEXT NOT NULL,
  secret_hash TEXT NOT NULL,
  encrypted_secret TEXT,
  proof JSONB NOT NULL,
  exported_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (brand, batch_id, serial_hash),
  FOREIGN KEY (brand, batch_id) REFERENCES batches(brand, batch_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_batch_units_brand_batch_created_at ON batch_units(brand, batch_id, created_at ASC);

CREATE TABLE IF NOT EXISTS units (
  unit_id TEXT PRIMARY KEY,
  brand TEXT NOT NULL,
  batch_id TEXT NOT NULL,
  owner TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'Active',
  activated_at BIGINT NOT NULL,
  warranty_expiry BIGINT NOT NULL,
  claims_used INTEGER NOT NULL DEFAULT 0,
  duplicate_attempts INTEGER NOT NULL DEFAULT 0,
  scan_count BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (brand, batch_id) REFERENCES batches(brand, batch_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_units_owner ON units(owner);
CREATE INDEX IF NOT EXISTS idx_units_brand_batch ON units(brand, batch_id);
CREATE INDEX IF NOT EXISTS idx_units_status_warranty_expiry ON units(status, warranty_expiry);

CREATE TABLE IF NOT EXISTS unit_events (
  id TEXT PRIMARY KEY,
  unit_id TEXT,
  brand TEXT,
  batch_id TEXT,
  type TEXT NOT NULL,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  ledger BIGINT NOT NULL,
  tx_hash TEXT NOT NULL,
  finalized BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_unit_events_unit_id ON unit_events(unit_id, ledger ASC);

-- Partitioned high-volume raw event log (100,000 ledgers per range partition)
CREATE TABLE IF NOT EXISTS raw_events (
  id TEXT NOT NULL,
  contract_id TEXT,
  type TEXT NOT NULL,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  ledger BIGINT NOT NULL,
  tx_hash TEXT NOT NULL,
  finalized BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (id, ledger)
) PARTITION BY RANGE (ledger);

CREATE INDEX IF NOT EXISTS idx_raw_events_ledger ON raw_events (ledger);
CREATE INDEX IF NOT EXISTS idx_raw_events_contract_ledger ON raw_events (contract_id, ledger);

CREATE TABLE IF NOT EXISTS raw_events_p0
  PARTITION OF raw_events FOR VALUES FROM (0) TO (100000);
CREATE TABLE IF NOT EXISTS raw_events_p100000
  PARTITION OF raw_events FOR VALUES FROM (100000) TO (200000);
CREATE TABLE IF NOT EXISTS raw_events_default
  PARTITION OF raw_events DEFAULT;

-- Partitioned unit transfer history (100,000 ledgers per range partition)
CREATE TABLE IF NOT EXISTS unit_transfers (
  id TEXT NOT NULL,
  unit_id TEXT NOT NULL,
  from_account TEXT NOT NULL,
  to_account TEXT NOT NULL,
  ledger BIGINT NOT NULL,
  tx_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (id, ledger)
) PARTITION BY RANGE (ledger);

CREATE INDEX IF NOT EXISTS idx_unit_transfers_unit_ledger ON unit_transfers (unit_id, ledger DESC);

CREATE TABLE IF NOT EXISTS unit_transfers_p0
  PARTITION OF unit_transfers FOR VALUES FROM (0) TO (100000);
CREATE TABLE IF NOT EXISTS unit_transfers_p100000
  PARTITION OF unit_transfers FOR VALUES FROM (100000) TO (200000);
CREATE TABLE IF NOT EXISTS unit_transfers_default
  PARTITION OF unit_transfers DEFAULT;

CREATE TABLE IF NOT EXISTS claims (
  unit_id TEXT NOT NULL REFERENCES units(unit_id) ON DELETE CASCADE,
  claim_id INTEGER NOT NULL,
  service_center TEXT NOT NULL,
  outcome TEXT NOT NULL DEFAULT 'Pending',
  report_hash TEXT NOT NULL DEFAULT '',
  filed_at BIGINT NOT NULL,
  resolved_at BIGINT,
  PRIMARY KEY (unit_id, claim_id)
);

CREATE INDEX IF NOT EXISTS idx_claims_service_center ON claims(service_center, outcome);
CREATE INDEX IF NOT EXISTS idx_claims_service_center_filed_at ON claims(service_center, filed_at DESC);

CREATE TABLE IF NOT EXISTS files (
  hash TEXT PRIMARY KEY,
  uploader TEXT NOT NULL,
  mime TEXT NOT NULL,
  size BIGINT NOT NULL,
  storage_key TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS scans (
  id BIGSERIAL PRIMARY KEY,
  unit_id TEXT NOT NULL,
  ip_hash TEXT NOT NULL,
  ua_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_scans_unit_id ON scans(unit_id, created_at DESC);

CREATE TABLE IF NOT EXISTS indexer_state (
  id TEXT PRIMARY KEY,
  last_ledger BIGINT NOT NULL DEFAULT 0,
  last_cursor TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS auth_challenges (
  nonce TEXT PRIMARY KEY,
  account TEXT NOT NULL,
  message TEXT NOT NULL,
  expires_at BIGINT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_auth_challenges_expires_at ON auth_challenges(expires_at);

CREATE TABLE IF NOT EXISTS transfer_offers (
  unit_id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL,
  expires_at BIGINT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS rate_limit_hits (
  bucket_key TEXT NOT NULL,
  hit_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_rate_limit_hits_key ON rate_limit_hits(bucket_key, hit_at DESC);

CREATE TABLE IF NOT EXISTS sponsor_spend (
  bucket_key TEXT NOT NULL,
  stroops BIGINT NOT NULL,
  spent_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sponsor_spend_key ON sponsor_spend(bucket_key, spent_at DESC);

CREATE TABLE IF NOT EXISTS passkey_wallets (
  credential_id TEXT PRIMARY KEY,
  wallet_address TEXT NOT NULL,
  public_key_hex TEXT NOT NULL,
  salt_hex TEXT NOT NULL,
  recovery_address TEXT,
  deployed BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_passkey_wallets_address ON passkey_wallets(wallet_address);

CREATE TABLE IF NOT EXISTS unit_provenance_edges (
  id TEXT PRIMARY KEY,
  unit_id TEXT NOT NULL,
  from_node TEXT NOT NULL,
  to_node TEXT NOT NULL,
  transition_type TEXT NOT NULL,
  tx_hash TEXT NOT NULL,
  block_time TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_unit_provenance_edges_unit_id
  ON unit_provenance_edges(unit_id, block_time ASC);

CREATE TABLE IF NOT EXISTS nfc_tags (
  tag_uid TEXT PRIMARY KEY,
  unit_id TEXT NOT NULL,
  brand TEXT NOT NULL,
  encrypted_aes_key TEXT NOT NULL,
  last_counter BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_nfc_tags_unit_id ON nfc_tags(unit_id);

CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY,
  key_hash TEXT NOT NULL UNIQUE,
  partner_name TEXT NOT NULL,
  rate_limit_per_min INTEGER NOT NULL DEFAULT 120,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_api_keys_key_hash ON api_keys(key_hash);
