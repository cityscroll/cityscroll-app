-- A daily claim is also the allowlist for a single delivery to the probe mailbox.
CREATE TABLE IF NOT EXISTS mail_probes (
  probe_id TEXT PRIMARY KEY NOT NULL,
  scheduled_day TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('welcome', 'digest')),
  sent_at TEXT NOT NULL,
  received_at TEXT,
  transit_seconds REAL,
  spf TEXT,
  dkim TEXT,
  dmarc TEXT,
  subject TEXT,
  html TEXT,
  UNIQUE (scheduled_day, kind)
);

-- Keep missed sends across the next daily run, including before routing is enabled.
CREATE TRIGGER IF NOT EXISTS mail_probes_expire AFTER INSERT ON mail_probes
BEGIN
  DELETE FROM mail_probes WHERE received_at IS NULL
    AND sent_at < strftime('%Y-%m-%dT%H:%M:%fZ', NEW.sent_at, '-3 days');
END;

CREATE TRIGGER IF NOT EXISTS mail_probes_prune AFTER UPDATE OF received_at ON mail_probes
BEGIN
  DELETE FROM mail_probes WHERE rowid IN (
    SELECT rowid FROM mail_probes WHERE received_at IS NOT NULL
    ORDER BY received_at DESC, rowid DESC LIMIT -1 OFFSET 30
  );
END;
