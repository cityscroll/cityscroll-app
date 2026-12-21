-- A recovery-hold release is another owner decision on the same append-only ledger.
-- SQLite cannot alter a CHECK, so the table is rebuilt. Existing rows are copied
-- unchanged. The append-only triggers are recreated on the replacement table.

CREATE TABLE desk_release_audit_next (
  seq             INTEGER PRIMARY KEY NOT NULL,
  prev_hash       TEXT NOT NULL UNIQUE,
  event_hash      TEXT NOT NULL UNIQUE,
  at              TEXT NOT NULL,
  action          TEXT NOT NULL
                  CHECK (action IN ('review', 'test', 'release', 'audit-read', 'legacy-test', 'recovery-hold')),
  phase           TEXT NOT NULL CHECK (phase IN ('intent', 'result', 'denial')),
  outcome         TEXT NOT NULL,
  actor_subject   TEXT,
  version_digest  TEXT,
  audience_count  INTEGER,
  request_id      TEXT NOT NULL,
  receipt         TEXT,
  review_id       TEXT
);

INSERT INTO desk_release_audit_next (
  seq, prev_hash, event_hash, at, action, phase, outcome, actor_subject,
  version_digest, audience_count, request_id, receipt, review_id
)
SELECT
  seq, prev_hash, event_hash, at, action, phase, outcome, actor_subject,
  version_digest, audience_count, request_id, receipt, review_id
FROM desk_release_audit;

DROP TRIGGER IF EXISTS desk_release_audit_no_update;
DROP TRIGGER IF EXISTS desk_release_audit_no_delete;
DROP TABLE desk_release_audit;
ALTER TABLE desk_release_audit_next RENAME TO desk_release_audit;

CREATE TRIGGER desk_release_audit_no_update BEFORE UPDATE ON desk_release_audit
BEGIN
  SELECT RAISE(ABORT, 'desk_release_audit is append-only');
END;

CREATE TRIGGER desk_release_audit_no_delete BEFORE DELETE ON desk_release_audit
BEGIN
  SELECT RAISE(ABORT, 'desk_release_audit is append-only');
END;
