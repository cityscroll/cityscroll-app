-- Captured mail stays in the development database.
CREATE TABLE IF NOT EXISTS mail_sink (
  id TEXT PRIMARY KEY NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  kind TEXT NOT NULL,
  "to" TEXT NOT NULL,
  "from" TEXT,
  reply_to TEXT,
  subject TEXT NOT NULL,
  html TEXT,
  text TEXT,
  headers TEXT,
  idempotency_key TEXT UNIQUE
);

-- Keep capture and pruning atomic, including when multiple requests send at once.
CREATE TRIGGER IF NOT EXISTS mail_sink_prune AFTER INSERT ON mail_sink
BEGIN
  DELETE FROM mail_sink
  WHERE rowid < (SELECT rowid FROM mail_sink ORDER BY rowid DESC LIMIT 1 OFFSET 199);
END;
