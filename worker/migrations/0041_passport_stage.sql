-- Staging tables for the daily PASSPort snapshot.
-- The serving tables are replaced only after a staged load matches the parsed
-- dump. A failed or interrupted attempt leaves the previous serving rows and
-- their ingested_at untouched.

CREATE TABLE IF NOT EXISTS passport_contracts_stage (
  epin            TEXT NOT NULL,
  epin_norm       TEXT NOT NULL,
  ctr_id          TEXT,
  contract_id     TEXT,
  title           TEXT,
  agency          TEXT,
  vendor          TEXT,
  status          TEXT,
  procurement_method TEXT,
  contract_type   TEXT,
  award_amount    REAL,
  current_amount  REAL,
  encumbered_amount REAL,
  paid_amount     REAL,
  start_date      TEXT,
  end_date        TEXT,
  registration_date TEXT,
  payload         TEXT,
  ingested_at     TEXT NOT NULL,
  PRIMARY KEY (epin_norm, ctr_id)
);

CREATE TABLE IF NOT EXISTS passport_rfx_stage (
  epin            TEXT NOT NULL,
  epin_norm       TEXT NOT NULL,
  rfp_id          TEXT,
  procurement_name TEXT,
  agency          TEXT,
  rfx_status      TEXT,
  release_date    TEXT,
  due_date        TEXT,
  procurement_method TEXT,
  main_commodity  TEXT,
  industry        TEXT,
  payload         TEXT,
  ingested_at     TEXT NOT NULL,
  PRIMARY KEY (epin_norm, rfp_id)
);
