-- MinhaCompra licensing schema
-- D1 is intended to become the authoritative store for device/account bindings.

CREATE TABLE IF NOT EXISTS licenses (
  uid TEXT NOT NULL UNIQUE,
  device_id TEXT NOT NULL UNIQUE,
  plan TEXT NOT NULL CHECK (plan IN ('annual', 'lifetime')),
  status TEXT NOT NULL CHECK (status = 'active'),
  activated_at TEXT NOT NULL,
  expires_at TEXT,
  last_order_id TEXT NOT NULL UNIQUE,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS trials (
  device_id TEXT PRIMARY KEY,
  uid TEXT NOT NULL,
  started_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS activation_events (
  order_id TEXT PRIMARY KEY,
  payment_id TEXT NOT NULL UNIQUE,
  uid TEXT NOT NULL,
  device_id TEXT NOT NULL,
  plan TEXT NOT NULL CHECK (plan IN ('annual', 'lifetime')),
  outcome TEXT NOT NULL CHECK (outcome IN ('activated', 'device_conflict')),
  claim_token TEXT NOT NULL,
  processed_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_activation_events_device
  ON activation_events(device_id);

CREATE INDEX IF NOT EXISTS idx_trials_uid
  ON trials(uid);
