-- Checkpointed, evaluation-only review of a missed-digest recovery.
--
-- A run fixes its edition day and its observation cutoff once. Each account has one
-- checkpoint row, so an interrupted run repeats only the accounts that did not finish.
-- Queue messages carry only the run and account ids; these tables are the progress ledger.
--
-- The status lists are closed on purpose. No row here can say that mail was sent, that a
-- run was acknowledged or approved, or that a hold was cleared: those states do not exist.
-- Both tables start empty and nothing is backfilled.

CREATE TABLE IF NOT EXISTS digest_recovery_runs (
  run_id              TEXT PRIMARY KEY NOT NULL,
  edition_day         TEXT NOT NULL,
  observation_cutoff  TEXT NOT NULL,
  total_count         INTEGER NOT NULL DEFAULT 0,
  created_at          TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS digest_recovery_accounts (
  run_id            TEXT NOT NULL,
  subscriber_id     TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending', 'claimed', 'evaluated', 'failed', 'poisoned')),
  attempt_count     INTEGER NOT NULL DEFAULT 0,
  claim_owner       TEXT,
  claim_expires_at  TEXT,
  outcome_reason    TEXT,
  preview_count     INTEGER,
  omitted_count     INTEGER,
  result_digest     TEXT,
  error_code        TEXT,
  updated_at        TEXT NOT NULL,
  PRIMARY KEY (run_id, subscriber_id),
  FOREIGN KEY (run_id) REFERENCES digest_recovery_runs(run_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_digest_recovery_accounts_run_status
  ON digest_recovery_accounts(run_id, status);
