-- Periodic pre-aggregation of daily check totals, keyed per monitor. Populated by
-- advanceStatusSnapshot (src/db.ts), run every 6 hours from the scheduled handler rather than
-- on every public request -- see CLAUDE.md for the D1 read-quota incident this is for.
--
-- history_json holds one JSON array of {date, total, up} entries, one per day, for every
-- *complete* day strictly before through_date's following midnight -- i.e. everything except
-- "today", which is still accumulating checks and is instead read live and merged in at request
-- time (a query over one day's checks instead of the whole retention window).
CREATE TABLE status_snapshot (
  monitor_id INTEGER PRIMARY KEY REFERENCES monitors(id) ON DELETE CASCADE,
  through_date TEXT NOT NULL,  -- most recent complete UTC day (YYYY-MM-DD) covered by history_json
  history_json TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
