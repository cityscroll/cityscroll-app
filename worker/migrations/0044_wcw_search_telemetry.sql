-- Durable private search telemetry: one row per completed search execution and one
-- row per reader action on that execution's results.
--
-- Retention is indefinite by owner decision. There is deliberately no expiry column,
-- no purge trigger and no TTL here; rows are removed only by an explicit, reviewed
-- operator action, never by the schema.
--
-- These tables are private. account_label holds the full account label (email) of a
-- reader recognized from a server-verified session, resolved by the Worker and never
-- taken from the request body. They are read only behind the operator key and are
-- never projected into a public read model or statistics page.
--
-- Rows start empty and are never backfilled. Inserts are idempotent on the
-- client-minted ids (INSERT OR IGNORE), so a retried beacon cannot double-count.

CREATE TABLE IF NOT EXISTS wcw_search_executions (
  execution_id         TEXT PRIMARY KEY NOT NULL,
  received_at          TEXT NOT NULL,
  occurred_at          TEXT NOT NULL,
  traffic_class        TEXT NOT NULL
                       CHECK (traffic_class IN ('production', 'developer', 'synthetic')),
  surface              TEXT NOT NULL
                       CHECK (surface IN ('wincitywork_live', 'cityscroll_search')),
  visitor_id           TEXT NOT NULL,
  subscriber_id        TEXT,
  account_label        TEXT,
  search_session_id    TEXT NOT NULL,
  seq_index            INTEGER NOT NULL CHECK (seq_index >= 0),
  prev_execution_id    TEXT,
  ms_since_prev        INTEGER CHECK (ms_since_prev IS NULL OR ms_since_prev >= 0),
  query_raw            TEXT NOT NULL,
  query_normalized     TEXT NOT NULL,
  active_filters_json  TEXT NOT NULL DEFAULT '{}',
  has_profile_codes    INTEGER NOT NULL DEFAULT 0 CHECK (has_profile_codes IN (0, 1)),
  sort_mode            TEXT,
  outcome              TEXT NOT NULL
                       CHECK (outcome IN ('matched', 'partial', 'empty', 'unavailable')),
  total_count          INTEGER,
  open_cr_count        INTEGER,
  open_pp_count        INTEGER,
  planned_count        INTEGER,
  semantic_active      INTEGER NOT NULL DEFAULT 0 CHECK (semantic_active IN (0, 1)),
  expanded_terms_json  TEXT NOT NULL DEFAULT '[]',
  top_results_json     TEXT NOT NULL DEFAULT '[]',
  latency_ms           INTEGER CHECK (latency_ms IS NULL OR latency_ms >= 0)
);

CREATE INDEX IF NOT EXISTS idx_wcw_search_executions_surface_class_received
  ON wcw_search_executions (surface, traffic_class, received_at DESC);
CREATE INDEX IF NOT EXISTS idx_wcw_search_executions_session_seq
  ON wcw_search_executions (search_session_id, seq_index);
CREATE INDEX IF NOT EXISTS idx_wcw_search_executions_subscriber_received
  ON wcw_search_executions (subscriber_id, received_at DESC);
CREATE INDEX IF NOT EXISTS idx_wcw_search_executions_outcome_received
  ON wcw_search_executions (outcome, received_at DESC);

-- execution_id is indexed rather than declared as a foreign key: an interaction can
-- arrive before (or without) its execution row when beacons race or one is lost,
-- and telemetry must never refuse the later evidence because the earlier was dropped.
CREATE TABLE IF NOT EXISTS wcw_search_interactions (
  event_id             TEXT PRIMARY KEY NOT NULL,
  execution_id         TEXT NOT NULL,
  search_session_id    TEXT NOT NULL,
  occurred_at          TEXT NOT NULL,
  received_at          TEXT NOT NULL,
  traffic_class        TEXT NOT NULL
                       CHECK (traffic_class IN ('production', 'developer', 'synthetic')),
  action               TEXT NOT NULL
                       CHECK (action IN ('click_notice', 'pogo_back', 'open_plain', 'pursue_bid',
                                         'save_shortlist', 'alert_subscribe',
                                         'zero_result_recovery_click', 'adjacent_explore',
                                         'adjacent_dismiss')),
  notice_id            TEXT,
  rank_position        INTEGER CHECK (rank_position IS NULL OR rank_position >= 1),
  dwell_ms             INTEGER CHECK (dwell_ms IS NULL OR dwell_ms >= 0),
  target_meta_json     TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS idx_wcw_search_interactions_execution
  ON wcw_search_interactions (execution_id);
CREATE INDEX IF NOT EXISTS idx_wcw_search_interactions_session_occurred
  ON wcw_search_interactions (search_session_id, occurred_at);
