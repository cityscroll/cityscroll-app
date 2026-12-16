-- Owner-only review, inbox test and release decisions for one reviewed edition.
--
-- Three tables, all starting empty and never backfilled:
--
--   desk_release_reviews   one short-lived review bound to an immutable version digest.
--   desk_assertion_nonces  the single-use ids of verified Desk assertions.
--   desk_release_audit     an append-only, hash-chained record of every decision.
--
-- None of them stores a recipient address, a message subject or body, a signed assertion
-- or a review token. Recipients appear only as a count and inside one-way digests.

CREATE TABLE IF NOT EXISTS desk_release_reviews (
  review_id            TEXT PRIMARY KEY NOT NULL,
  edition_ref          TEXT NOT NULL,
  version_digest       TEXT NOT NULL,
  message_digest       TEXT NOT NULL,
  audience_digest      TEXT NOT NULL,
  consent_hold_digest  TEXT NOT NULL,
  audience_count       INTEGER NOT NULL,
  token_hash           TEXT NOT NULL UNIQUE,
  state                TEXT NOT NULL DEFAULT 'open'
                       CHECK (state IN ('open', 'testing', 'tested', 'test_failed', 'test_uncertain',
                                        'releasing', 'released', 'release_failed', 'release_uncertain')),
  created_at           TEXT NOT NULL,
  expires_at           TEXT NOT NULL,
  test_receipt         TEXT,
  tested_at            TEXT,
  release_receipt      TEXT,
  updated_at           TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_desk_release_reviews_edition_state
  ON desk_release_reviews(edition_ref, state);

CREATE TABLE IF NOT EXISTS desk_assertion_nonces (
  jti         TEXT PRIMARY KEY NOT NULL,
  expires_at  TEXT NOT NULL,
  seen_at     TEXT NOT NULL
);

-- seq is assigned by the writer as head + 1, so two writers that read the same head
-- collide on the primary key and one of them retries against the new head.
CREATE TABLE IF NOT EXISTS desk_release_audit (
  seq             INTEGER PRIMARY KEY NOT NULL,
  prev_hash       TEXT NOT NULL UNIQUE,
  event_hash      TEXT NOT NULL UNIQUE,
  at              TEXT NOT NULL,
  action          TEXT NOT NULL
                  CHECK (action IN ('review', 'test', 'release', 'audit-read', 'legacy-test')),
  phase           TEXT NOT NULL CHECK (phase IN ('intent', 'result', 'denial')),
  outcome         TEXT NOT NULL,
  actor_subject   TEXT,
  version_digest  TEXT,
  audience_count  INTEGER,
  request_id      TEXT NOT NULL,
  receipt         TEXT,
  review_id       TEXT
);

CREATE TRIGGER IF NOT EXISTS desk_release_audit_no_update BEFORE UPDATE ON desk_release_audit
BEGIN
  SELECT RAISE(ABORT, 'desk_release_audit is append-only');
END;

CREATE TRIGGER IF NOT EXISTS desk_release_audit_no_delete BEFORE DELETE ON desk_release_audit
BEGIN
  SELECT RAISE(ABORT, 'desk_release_audit is append-only');
END;
