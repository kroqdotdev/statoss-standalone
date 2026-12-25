-- The database of statoss-standalone 0.5.1, as its src/lib/db.ts made it.
CREATE TABLE IF NOT EXISTS checks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  site TEXT NOT NULL,
  monitor TEXT NOT NULL,
  ts INTEGER NOT NULL,
  ok INTEGER NOT NULL,
  status_code INTEGER,
  latency_ms INTEGER,
  error TEXT,
  maintenance INTEGER NOT NULL DEFAULT 0,
  dns_ms INTEGER,
  connect_ms INTEGER,
  tls_ms INTEGER,
  first_byte_ms INTEGER
);
CREATE INDEX IF NOT EXISTS idx_checks_site_cp_ts ON checks(site, monitor, ts);
CREATE INDEX IF NOT EXISTS idx_checks_ts ON checks(ts);
CREATE TABLE IF NOT EXISTS monitor_state (
  site TEXT NOT NULL,
  monitor TEXT NOT NULL,
  status TEXT NOT NULL,
  consecutive_fails INTEGER NOT NULL,
  consecutive_slow INTEGER NOT NULL DEFAULT 0,
  since INTEGER NOT NULL,
  last_alert_at INTEGER,
  checked_at INTEGER,
  expires_at INTEGER,
  PRIMARY KEY (site, monitor)
);
CREATE TABLE IF NOT EXISTS check_hour (
  site TEXT NOT NULL,
  monitor TEXT NOT NULL,
  ts INTEGER NOT NULL,
  total INTEGER NOT NULL DEFAULT 0,
  up INTEGER NOT NULL DEFAULT 0,
  timeouts INTEGER NOT NULL DEFAULT 0,
  slow INTEGER NOT NULL DEFAULT 0,
  maintenance INTEGER NOT NULL DEFAULT 0,
  latency_sum INTEGER NOT NULL DEFAULT 0,
  latency_n INTEGER NOT NULL DEFAULT 0,
  latency_p50 INTEGER,
  latency_p95 INTEGER,
  PRIMARY KEY (site, monitor, ts)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS component_state (
  site TEXT NOT NULL,
  component TEXT NOT NULL,
  state TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (site, component, at)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS deploy (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  site TEXT NOT NULL,
  version TEXT NOT NULL,
  note TEXT,
  url TEXT,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_deploy_site_at ON deploy(site, at);
CREATE TABLE IF NOT EXISTS notified (
  site TEXT NOT NULL,
  key TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (site, key)
);
CREATE TABLE IF NOT EXISTS heartbeat (
  site TEXT NOT NULL,
  monitor TEXT NOT NULL,
  last_ping_at INTEGER NOT NULL,
  PRIMARY KEY (site, monitor)
);
CREATE TABLE IF NOT EXISTS auto_incident (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  site TEXT NOT NULL,
  monitor TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  resolved_at INTEGER,
  error TEXT
);
CREATE INDEX IF NOT EXISTS idx_auto_incident_site ON auto_incident(site, started_at);
CREATE TABLE IF NOT EXISTS vendor_state (
  site TEXT NOT NULL,
  component TEXT NOT NULL,
  vendor TEXT NOT NULL,
  part TEXT,
  state TEXT NOT NULL,
  since INTEGER NOT NULL,
  PRIMARY KEY (site, component)
);
