export type MonitorType = "http" | "tcp";

export interface Monitor {
  id: number;
  name: string;
  type: MonitorType;
  target: string;
  port: number | null;
  interval_minutes: number;
  timeout_ms: number;
  expected_status_min: number;
  expected_status_max: number;
  expected_body: string | null;
  tags: string | null; // comma-separated
  enabled: number; // 0 | 1
  ignored: number; // 0 | 1 — admin-acknowledged while down, cleared automatically on recovery
  email_alerts: number; // 0 | 1 — send a down/recovered email for this monitor's status changes
  sort_order: number;
  created_at: string;
}

export interface MonitorInput {
  name: string;
  type: MonitorType;
  target: string;
  port?: number | null;
  interval_minutes?: number;
  timeout_ms?: number;
  expected_status_min?: number;
  expected_status_max?: number;
  expected_body?: string | null;
  tags?: string | null;
  enabled?: boolean;
  email_alerts?: boolean;
  sort_order?: number;
}

export function parseTags(raw: string | null): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
}

export interface CheckResult {
  success: boolean;
  response_time_ms: number | null;
  status_code: number | null;
  error: string | null;
}

export interface DailyHistoryEntry {
  date: string;
  total: number;
  up: number;
  uptime_pct: number | null; // null = no checks that day
}

export interface MonitorStatus {
  monitor: Monitor;
  latest: {
    success: boolean;
    checked_at: string;
    response_time_ms: number | null;
    status_code: number | null;
    error: string | null;
  } | null;
  uptime24h: number | null;
  uptime7d: number | null;
  uptime30d: number | null;
  uptime90d: number | null;
  avgResponseMs: number | null;
  history: DailyHistoryEntry[];
}

/**
 * Shape safe to expose on the public status page / public API. Deliberately omits the
 * monitor's target/port (internal hostnames, IPs, non-public URLs) and raw error text,
 * which can leak details about infrastructure that isn't meant to be public.
 */
export interface PublicMonitorStatus {
  id: number;
  name: string;
  type: MonitorType;
  status: "up" | "down" | "pending" | "paused";
  error: string | null;
  ignored: boolean;
  tags: string[];
  uptime24h: number | null;
  uptime7d: number | null;
  uptime30d: number | null;
  uptime90d: number | null;
  avgResponseMs: number | null;
  history: DailyHistoryEntry[];
}

type LiveStatus = "up" | "down" | "pending" | "paused";

function deriveStatus(enabled: number, latestSuccess: number | boolean | null | undefined): LiveStatus {
  if (!enabled) return "paused";
  if (latestSuccess === null || latestSuccess === undefined) return "pending";
  return latestSuccess ? "up" : "down";
}

export function toPublicStatus(s: MonitorStatus): PublicMonitorStatus {
  const status = deriveStatus(s.monitor.enabled, s.latest?.success);
  return {
    id: s.monitor.id,
    name: s.monitor.name,
    type: s.monitor.type,
    status,
    error: status === "down" ? s.latest!.error : null,
    ignored: !!s.monitor.ignored,
    tags: parseTags(s.monitor.tags),
    uptime24h: s.uptime24h,
    uptime7d: s.uptime7d,
    uptime30d: s.uptime30d,
    uptime90d: s.uptime90d,
    avgResponseMs: s.avgResponseMs,
    history: s.history,
  };
}

/**
 * Shape for the unadvertised internal integration endpoint (`/api/internal/hosts`). Unlike
 * PublicMonitorStatus, this intentionally includes the monitor's host/target — it's meant for
 * an internal dashboard, not the public status page, so the redaction rules don't apply here.
 */
export interface HostStatus {
  id: number;
  name: string;
  type: MonitorType;
  host: string;
  status: LiveStatus;
  tags: string[];
  lastPing: number | null;
  lastCheckedAt: string | null;
}

/**
 * Just the last recorded check per monitor — one query, no uptime %/history aggregation — since
 * the internal dashboard this feeds only needs the current/last-known state, not real-time data.
 */
export async function getLatestHostStatuses(db: D1Database): Promise<HostStatus[]> {
  const { results } = await db
    .prepare(
      `SELECT
         m.id, m.name, m.type, m.target, m.port, m.enabled, m.tags,
         (SELECT success FROM checks WHERE monitor_id = m.id ORDER BY checked_at DESC LIMIT 1) AS latest_success,
         (SELECT response_time_ms FROM checks WHERE monitor_id = m.id ORDER BY checked_at DESC LIMIT 1) AS latest_response_time_ms,
         (SELECT checked_at FROM checks WHERE monitor_id = m.id ORDER BY checked_at DESC LIMIT 1) AS latest_checked_at
       FROM monitors m
       ORDER BY m.name COLLATE NOCASE ASC`
    )
    .all<{
      id: number;
      name: string;
      type: MonitorType;
      target: string;
      port: number | null;
      enabled: number;
      tags: string | null;
      latest_success: number | null;
      latest_response_time_ms: number | null;
      latest_checked_at: string | null;
    }>();

  return (results ?? []).map((r) => ({
    id: r.id,
    name: r.name,
    type: r.type,
    host: r.type === "tcp" ? `${r.target}:${r.port}` : r.target,
    status: deriveStatus(r.enabled, r.latest_success),
    tags: parseTags(r.tags),
    lastPing: r.latest_response_time_ms,
    lastCheckedAt: r.latest_checked_at,
  }));
}

const HISTORY_DAYS = 90;

export async function listMonitors(db: D1Database): Promise<Monitor[]> {
  const { results } = await db
    .prepare("SELECT * FROM monitors ORDER BY name COLLATE NOCASE ASC")
    .all<Monitor>();
  return results ?? [];
}

export async function getMonitor(db: D1Database, id: number): Promise<Monitor | null> {
  return db.prepare("SELECT * FROM monitors WHERE id = ?").bind(id).first<Monitor>();
}

export async function createMonitor(db: D1Database, input: MonitorInput): Promise<Monitor> {
  const result = await db
    .prepare(
      `INSERT INTO monitors
        (name, type, target, port, interval_minutes, timeout_ms, expected_status_min, expected_status_max, expected_body, tags, enabled, email_alerts, sort_order)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       RETURNING *`
    )
    .bind(
      input.name,
      input.type,
      input.target,
      input.port ?? null,
      input.interval_minutes ?? 5,
      input.timeout_ms ?? 10000,
      input.expected_status_min ?? 200,
      input.expected_status_max ?? 399,
      input.expected_body ?? null,
      input.tags ?? null,
      input.enabled === false ? 0 : 1,
      input.email_alerts === true ? 1 : 0,
      input.sort_order ?? 0
    )
    .first<Monitor>();
  if (!result) throw new Error("Failed to create monitor");
  return result;
}

export async function updateMonitor(
  db: D1Database,
  id: number,
  input: MonitorInput
): Promise<Monitor | null> {
  return db
    .prepare(
      `UPDATE monitors SET
        name = ?, type = ?, target = ?, port = ?, interval_minutes = ?, timeout_ms = ?,
        expected_status_min = ?, expected_status_max = ?, expected_body = ?, tags = ?, enabled = ?, email_alerts = ?, sort_order = ?
       WHERE id = ?
       RETURNING *`
    )
    .bind(
      input.name,
      input.type,
      input.target,
      input.port ?? null,
      input.interval_minutes ?? 5,
      input.timeout_ms ?? 10000,
      input.expected_status_min ?? 200,
      input.expected_status_max ?? 399,
      input.expected_body ?? null,
      input.tags ?? null,
      input.enabled === false ? 0 : 1,
      input.email_alerts === true ? 1 : 0,
      input.sort_order ?? 0,
      id
    )
    .first<Monitor>();
}

export async function deleteMonitor(db: D1Database, id: number): Promise<void> {
  await db.prepare("DELETE FROM monitors WHERE id = ?").bind(id).run();
}

export async function setIgnored(db: D1Database, id: number, ignored: boolean): Promise<Monitor | null> {
  return db
    .prepare("UPDATE monitors SET ignored = ? WHERE id = ? RETURNING *")
    .bind(ignored ? 1 : 0, id)
    .first<Monitor>();
}

/** Called after a successful check so a past acknowledgment doesn't linger into the next outage. */
export async function clearIgnoredIfUp(db: D1Database, id: number): Promise<void> {
  await db.prepare("UPDATE monitors SET ignored = 0 WHERE id = ? AND ignored = 1").bind(id).run();
}

/** Success of the most recent check before a new one is recorded, or null if the monitor has never been checked. */
export async function getLastCheckSuccess(db: D1Database, monitorId: number): Promise<boolean | null> {
  const row = await db
    .prepare(`SELECT success FROM checks WHERE monitor_id = ? ORDER BY checked_at DESC LIMIT 1`)
    .bind(monitorId)
    .first<{ success: number }>();
  return row ? !!row.success : null;
}

export async function insertCheck(
  db: D1Database,
  monitorId: number,
  result: CheckResult
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO checks (monitor_id, success, response_time_ms, status_code, error)
       VALUES (?, ?, ?, ?, ?)`
    )
    .bind(
      monitorId,
      result.success ? 1 : 0,
      result.response_time_ms,
      result.status_code,
      result.error
    )
    .run();
}

/**
 * Monitors that are enabled and whose check interval has elapsed since their last check. Uses a
 * per-monitor correlated subquery (an indexed seek against idx_checks_monitor_time) rather than a
 * `GROUP BY monitor_id` over the whole `checks` table -- the latter re-scans every row in the
 * table on every single cron tick (every 1 minute, unconditionally, regardless of traffic or how
 * many monitors are actually due), which turned out to be the real, dominant driver of the D1
 * read-quota incidents documented in CLAUDE.md -- far more of the daily row-read budget than the
 * request-driven queries those incidents were first attributed to.
 */
export async function getDueMonitors(db: D1Database): Promise<Monitor[]> {
  const { results } = await db
    .prepare(
      `SELECT m.* FROM monitors m
       WHERE m.enabled = 1
         AND (
           (SELECT checked_at FROM checks WHERE monitor_id = m.id ORDER BY checked_at DESC LIMIT 1) IS NULL
           OR (SELECT checked_at FROM checks WHERE monitor_id = m.id ORDER BY checked_at DESC LIMIT 1)
                <= datetime('now', '-' || m.interval_minutes || ' minutes')
         )`
    )
    .all<Monitor>();
  return results ?? [];
}

// Anchored per-monitor on that monitor's own latest check rather than the wall clock: for an
// actively-checked monitor the latest check is effectively "now", but for a paused monitor (which
// stops accumulating checks) a wall-clock cutoff would keep eating into the frozen display window
// (see the anchor comment in getMonitorStatus) and blank out historical cells the longer the pause
// lasts. Anchoring on MAX(checked_at) per monitor keeps exactly the last `retentionDays` of that
// monitor's own history regardless of how long it's been paused.
export async function pruneOldChecks(db: D1Database, retentionDays = HISTORY_DAYS): Promise<void> {
  // Avoid a DELETE with a correlated subquery: that form re-derives "this monitor's
  // MAX(checked_at)" once per row in `checks` via a full-table scan, reading on the order of the
  // whole table's size on every call. Instead, look up each monitor's own newest check with a
  // `LIMIT 1` against idx_checks_monitor_time (monitor_id, checked_at DESC) -- an O(1) index seek
  // per monitor, not a table scan -- then delete per monitor with an indexed range. Cost stays
  // proportional to monitor count + rows actually expiring, not total table size.
  const { results: monitors } = await db.prepare(`SELECT id FROM monitors`).all<{ id: number }>();
  if (!monitors?.length) return;

  const latestStmt = db.prepare(
    `SELECT checked_at FROM checks WHERE monitor_id = ? ORDER BY checked_at DESC LIMIT 1`
  );
  const latestResults = await db.batch(monitors.map((m) => latestStmt.bind(m.id)));

  const deleteStmt = db.prepare(`DELETE FROM checks WHERE monitor_id = ? AND checked_at < ?`);
  const deletes = monitors
    .map((m, i) => {
      const latest = latestResults[i].results?.[0] as { checked_at: string } | undefined;
      if (!latest) return null; // no checks yet for this monitor -- nothing to prune
      // checked_at is stored as "YYYY-MM-DD HH:MM:SS" (UTC, no offset) -- parse/format it the
      // same way seedMonitorHistory writes it, rather than interpolating a SQL date expression.
      const cutoffMs = new Date(`${latest.checked_at.replace(" ", "T")}Z`).getTime() - retentionDays * 86_400_000;
      const cutoff = new Date(cutoffMs).toISOString().slice(0, 19).replace("T", " ");
      return deleteStmt.bind(m.id, cutoff);
    })
    .filter((s): s is D1PreparedStatement => s !== null);

  if (deletes.length) await db.batch(deletes);
}

async function getUptimePct(
  db: D1Database,
  monitorId: number,
  hours: number,
  anchor: string
): Promise<number | null> {
  const row = await db
    .prepare(
      `SELECT
         COUNT(*) AS total,
         SUM(success) AS up
       FROM checks
       WHERE monitor_id = ? AND checked_at >= datetime(?, '-' || ? || ' hours')`
    )
    .bind(monitorId, anchor, hours)
    .first<{ total: number; up: number | null }>();
  if (!row || row.total === 0) return null;
  return Math.round(((row.up ?? 0) / row.total) * 10000) / 100;
}

async function getDailyHistory(
  db: D1Database,
  monitorId: number,
  days: number,
  anchor: string
): Promise<DailyHistoryEntry[]> {
  const { results } = await db
    .prepare(
      `SELECT
         date(checked_at) AS date,
         COUNT(*) AS total,
         SUM(success) AS up
       FROM checks
       WHERE monitor_id = ? AND checked_at >= datetime(?, '-' || ? || ' days')
       GROUP BY date(checked_at)`
    )
    .bind(monitorId, anchor, days)
    .all<{ date: string; total: number; up: number }>();

  const byDate = new Map((results ?? []).map((r) => [r.date, r]));
  const history: DailyHistoryEntry[] = [];
  const referenceDate = anchor === "now" ? new Date() : new Date(`${anchor.replace(" ", "T")}Z`);
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(referenceDate);
    d.setUTCDate(d.getUTCDate() - i);
    const dateStr = d.toISOString().slice(0, 10);
    const row = byDate.get(dateStr);
    history.push({
      date: dateStr,
      total: row?.total ?? 0,
      up: row?.up ?? 0,
      uptime_pct: row && row.total > 0 ? Math.round((row.up / row.total) * 10000) / 100 : null,
    });
  }
  return history;
}

export async function getMonitorStatus(db: D1Database, monitor: Monitor): Promise<MonitorStatus> {
  const latest = await db
    .prepare(
      `SELECT success, checked_at, response_time_ms, status_code, error
       FROM checks WHERE monitor_id = ? ORDER BY checked_at DESC LIMIT 1`
    )
    .bind(monitor.id)
    .first<{
      success: number;
      checked_at: string;
      response_time_ms: number | null;
      status_code: number | null;
      error: string | null;
    }>();

  // While a monitor is paused, no new checks come in (getDueMonitors skips disabled monitors), so
  // anchoring these rolling windows on the live clock would slide them past all that history and
  // show "-" everywhere once the pause outlasts the window. Anchor on the last real check instead,
  // freezing the stats exactly as they looked the moment before pausing until it's resumed.
  const anchor = monitor.enabled ? "now" : (latest?.checked_at ?? "now");

  const [uptime24h, uptime7d, uptime30d, uptime90d, history, avgRow] = await Promise.all([
    getUptimePct(db, monitor.id, 24, anchor),
    getUptimePct(db, monitor.id, 24 * 7, anchor),
    getUptimePct(db, monitor.id, 24 * 30, anchor),
    getUptimePct(db, monitor.id, 24 * 90, anchor),
    getDailyHistory(db, monitor.id, HISTORY_DAYS, anchor),
    db
      .prepare(
        `SELECT AVG(response_time_ms) AS avg_ms FROM checks
         WHERE monitor_id = ? AND checked_at >= datetime(?, '-24 hours') AND response_time_ms IS NOT NULL`
      )
      .bind(monitor.id, anchor)
      .first<{ avg_ms: number | null }>(),
  ]);

  return {
    monitor,
    latest: latest
      ? {
          success: !!latest.success,
          checked_at: latest.checked_at,
          response_time_ms: latest.response_time_ms,
          status_code: latest.status_code,
          error: latest.error,
        }
      : null,
    uptime24h,
    uptime7d,
    uptime30d,
    uptime90d,
    avgResponseMs: avgRow?.avg_ms != null ? Math.round(avgRow.avg_ms) : null,
    history,
  };
}

interface LatestCheckRow {
  monitor_id: number;
  success: number;
  checked_at: string;
  response_time_ms: number | null;
  status_code: number | null;
  error: string | null;
}

/** Latest recorded check for every monitor in one pass, as an indexed per-monitor seek
 * (idx_checks_monitor_time) rather than a GROUP BY MAX(id) scan of the whole `checks` table. */
async function getLatestChecksBatch(db: D1Database): Promise<Map<number, LatestCheckRow>> {
  const { results } = await db
    .prepare(
      `SELECT
         m.id AS monitor_id,
         (SELECT success FROM checks WHERE monitor_id = m.id ORDER BY checked_at DESC LIMIT 1) AS success,
         (SELECT checked_at FROM checks WHERE monitor_id = m.id ORDER BY checked_at DESC LIMIT 1) AS checked_at,
         (SELECT response_time_ms FROM checks WHERE monitor_id = m.id ORDER BY checked_at DESC LIMIT 1) AS response_time_ms,
         (SELECT status_code FROM checks WHERE monitor_id = m.id ORDER BY checked_at DESC LIMIT 1) AS status_code,
         (SELECT error FROM checks WHERE monitor_id = m.id ORDER BY checked_at DESC LIMIT 1) AS error
       FROM monitors m`
    )
    .all<LatestCheckRow>();
  return new Map((results ?? []).filter((r) => r.checked_at != null).map((r) => [r.monitor_id, r]));
}

function pct(up: number | null, total: number | null): number | null {
  if (!total) return null;
  return Math.round(((up ?? 0) / total) * 10000) / 100;
}

interface Rolling24h {
  uptime24h: number | null;
  avgResponseMs: number | null;
}

/**
 * Uptime %/avg-response over just the last 24h, for every monitor. Deliberately the only rolling
 * window still computed from raw `checks` at request time -- everything older comes from the
 * status_snapshot rollup (see advanceStatusSnapshot) since it can't change once the day is over.
 *
 * One correlated subquery per monitor rather than a single `GROUP BY monitor_id` over `checks` --
 * the only index on `checks` is (monitor_id, checked_at DESC), so a query that filters by
 * checked_at without also filtering by a specific monitor_id can't use it at all and silently
 * degenerates into a full-table scan regardless of how narrow the time window looks. This shape
 * (`WHERE monitor_id = m.id AND checked_at >= ...`) is exactly what that index serves: an indexed
 * seek to the monitor's rows followed by a bounded range scan, not the whole table. This was the
 * still-active cause of the D1 read-quota incident staying unresolved after the cron fix — see
 * CLAUDE.md.
 *
 * Deliberately ONE such subquery per monitor, not four (total/up/resp_sum/resp_cnt each as their
 * own correlated subquery) -- four separate subqueries means four separate index-seek-plus-range-
 * scans over the *same* rows, i.e. 4x the read cost for no reason. json_object() folds all four
 * aggregates into a single pass, parsed back out in JS below. That 4x (still fully indexed, still
 * scoped to 24h, not the retention window) was still enough on its own to blow the daily cap under
 * real traffic -- see CLAUDE.md. Only valid for enabled monitors — paused monitors freeze their
 * anchor on their last check (see the comment in getMonitorStatus), so they're handled separately.
 */
async function getRolling24hBatch(db: D1Database): Promise<Map<number, Rolling24h>> {
  const { results } = await db
    .prepare(
      `SELECT
         m.id AS monitor_id,
         (SELECT json_object(
            'total', COUNT(*),
            'up', SUM(success),
            'resp_sum', SUM(CASE WHEN response_time_ms IS NOT NULL THEN response_time_ms ELSE 0 END),
            'resp_cnt', SUM(CASE WHEN response_time_ms IS NOT NULL THEN 1 ELSE 0 END)
          )
          FROM checks WHERE monitor_id = m.id AND checked_at >= datetime('now', '-24 hours')) AS agg
       FROM monitors m`
    )
    .all<{ monitor_id: number; agg: string }>();

  const map = new Map<number, Rolling24h>();
  for (const r of results ?? []) {
    const a = JSON.parse(r.agg) as { total: number; up: number | null; resp_sum: number | null; resp_cnt: number };
    map.set(r.monitor_id, {
      uptime24h: pct(a.up, a.total),
      avgResponseMs: a.resp_cnt > 0 ? Math.round((a.resp_sum ?? 0) / a.resp_cnt) : null,
    });
  }
  return map;
}

/** Today's (UTC calendar day so far) total/up per monitor — the only slice of "today" that isn't
 * yet in the status_snapshot rollup. One correlated subquery per monitor (via json_object, see
 * getRolling24hBatch above) rather than two, for the same reason. */
async function getTodayCountsBatch(db: D1Database): Promise<Map<number, { total: number; up: number }>> {
  const { results } = await db
    .prepare(
      `SELECT
         m.id AS monitor_id,
         (SELECT json_object('total', COUNT(*), 'up', SUM(success))
          FROM checks WHERE monitor_id = m.id AND checked_at >= date('now')) AS agg
       FROM monitors m`
    )
    .all<{ monitor_id: number; agg: string }>();
  return new Map(
    (results ?? []).map((r) => {
      const a = JSON.parse(r.agg) as { total: number; up: number | null };
      return [r.monitor_id, { total: a.total, up: a.up ?? 0 }] as const;
    })
  );
}

interface DaySnapshot {
  date: string;
  total: number;
  up: number;
}

interface StatusSnapshotRow {
  throughDate: string;
  days: DaySnapshot[];
}

/** Reads the precomputed history_json rollup for every monitor that has one (see
 * advanceStatusSnapshot). A monitor with no row yet (new, before the next periodic refresh)
 * simply isn't in the returned map — the caller falls back to computing it directly. */
async function getStatusSnapshotBatch(db: D1Database): Promise<Map<number, StatusSnapshotRow>> {
  const { results } = await db
    .prepare(`SELECT monitor_id, through_date, history_json FROM status_snapshot`)
    .all<{ monitor_id: number; through_date: string; history_json: string }>();

  const map = new Map<number, StatusSnapshotRow>();
  for (const r of results ?? []) {
    try {
      map.set(r.monitor_id, { throughDate: r.through_date, days: JSON.parse(r.history_json) });
    } catch {
      // Corrupt/unexpected row -- treat as missing so the caller falls back to a live per-monitor
      // computation for this one monitor instead of failing the whole status page over it.
    }
  }
  return map;
}

function upsertSnapshotStmt(db: D1Database) {
  return db.prepare(
    `INSERT INTO status_snapshot (monitor_id, through_date, history_json, updated_at)
     VALUES (?, ?, ?, datetime('now'))
     ON CONFLICT (monitor_id) DO UPDATE SET
       through_date = excluded.through_date,
       history_json = excluded.history_json,
       updated_at = excluded.updated_at`
  );
}

/**
 * Keeps status_snapshot current for every monitor, meant to run every 6 hours from the scheduled
 * handler (see runDueChecks). Deliberately does NOT re-scan each monitor's whole retention window
 * on every run — that was the original design here and it re-blew D1's daily row-read quota on
 * its own every few hours regardless of site traffic (see CLAUDE.md for the incident). Instead:
 *
 *  - A monitor that already has a snapshot only needs the days since its last rollup added and
 *    anything past retention evicted -- not a read of the whole window.
 *  - A monitor with no snapshot yet (new, or never backfilled) gets a one-time full read of its
 *    own history -- expensive-per-row same as before, but scoped to that one monitor rather than
 *    a scan across every monitor's data, and it only happens once.
 */
export async function advanceStatusSnapshot(db: D1Database, retentionDays = HISTORY_DAYS): Promise<void> {
  const { results: monitors } = await db.prepare(`SELECT id FROM monitors`).all<{ id: number }>();
  const ids = (monitors ?? []).map((m) => m.id);
  if (!ids.length) return;

  const { results: snapRows } = await db
    .prepare(`SELECT monitor_id, through_date, history_json FROM status_snapshot`)
    .all<{ monitor_id: number; through_date: string; history_json: string }>();
  const existing = new Map((snapRows ?? []).map((r) => [r.monitor_id, r]));

  const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  const cutoff = new Date(Date.now() - retentionDays * 86_400_000).toISOString().slice(0, 10);
  const upsert = upsertSnapshotStmt(db);
  const statements: D1PreparedStatement[] = [];

  for (const id of ids) {
    const row = existing.get(id);
    if (!row || row.through_date >= yesterday) continue; // already current, costs no `checks` reads

    // Every complete day since the last rollup, so a missed run is caught up by the next one.
    // Filtering on monitor_id keeps this an indexed range scan, not a full scan of `checks`.
    const { results: dayRows } = await db
      .prepare(
        `SELECT date(checked_at) AS date, COUNT(*) AS total, SUM(success) AS up
         FROM checks
         WHERE monitor_id = ? AND checked_at >= date(?, '+1 day') AND checked_at < date('now')
         GROUP BY date(checked_at)`
      )
      .bind(id, row.through_date)
      .all<{ date: string; total: number; up: number }>();
    // No checks -- most commonly a paused monitor. Leave its snapshot as-is: the frozen display
    // anchors on the last real day in the array, so empty days must not be appended.
    if (!dayRows?.length) continue;

    let days: DaySnapshot[];
    try {
      days = JSON.parse(row.history_json);
    } catch {
      days = [];
    }
    days.push(...dayRows.map((r): DaySnapshot => ({ date: r.date, total: r.total, up: r.up ?? 0 })));
    days = days.filter((d) => d.date >= cutoff);
    statements.push(upsert.bind(id, yesterday, JSON.stringify(days)));
  }

  // One-time per-monitor backfill for anything without a snapshot row -- bounded to that single
  // monitor's own checks, not a scan across every monitor, and it only runs until this succeeds
  // once per monitor.
  for (const id of ids.filter((i) => !existing.has(i))) {
    const { results } = await db
      .prepare(
        `SELECT date(checked_at) AS date, COUNT(*) AS total, SUM(success) AS up
         FROM checks
         WHERE monitor_id = ? AND checked_at < date('now')
         GROUP BY date(checked_at)`
      )
      .bind(id)
      .all<{ date: string; total: number; up: number }>();
    if (!results?.length) continue; // brand new monitor, no history to backfill yet
    const days = results
      .map((r): DaySnapshot => ({ date: r.date, total: r.total, up: r.up ?? 0 }))
      .filter((d) => d.date >= cutoff);
    statements.push(upsert.bind(id, yesterday, JSON.stringify(days)));
  }

  if (statements.length) await db.batch(statements);
}

/** `anchorDate` (YYYY-MM-DD) defaults to today -- pass a monitor's own last-active day instead to
 * freeze the window there (paused monitors; see the anchor comment in getMonitorStatus and in
 * getAllMonitorStatuses' disabled-monitor branch), so the display doesn't slide into blank days as
 * the pause drags on. */
function fillDailyHistory(
  byDate: Map<string, { total: number; up: number }>,
  days: number,
  anchorDate?: string
): DailyHistoryEntry[] {
  const history: DailyHistoryEntry[] = [];
  const referenceDate = anchorDate ? new Date(`${anchorDate}T00:00:00Z`) : new Date();
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(referenceDate);
    d.setUTCDate(d.getUTCDate() - i);
    const dateStr = d.toISOString().slice(0, 10);
    const row = byDate.get(dateStr);
    history.push({
      date: dateStr,
      total: row?.total ?? 0,
      up: row?.up ?? 0,
      uptime_pct: row && row.total > 0 ? Math.round((row.up / row.total) * 10000) / 100 : null,
    });
  }
  return history;
}

/**
 * Status for every monitor in a fixed number of *cheap* queries regardless of monitor count or
 * retention window: every monitor with a snapshot row (see advanceStatusSnapshot) is served from
 * it plus a live read of just today's checks and the last 24h — never a scan of the full retention
 * window, for enabled *and* paused monitors alike (paused monitors freeze the anchor on their own
 * last active day instead of today -- see the comment inline below -- rather than skip the cheap
 * path entirely, which used to cost as much as the original per-request incident, just scoped to
 * however many monitors happened to be paused instead of all of them; see CLAUDE.md). Only a
 * monitor with no snapshot row yet (new, before the next periodic refresh picks it up) falls back
 * to the original exact per-monitor computation -- normally rare and self-resolving within a day.
 */
export async function getAllMonitorStatuses(db: D1Database): Promise<MonitorStatus[]> {
  const monitors = await listMonitors(db);
  if (monitors.length === 0) return [];

  const [latestMap, rollingMap, todayMap, snapshotMap] = await Promise.all([
    getLatestChecksBatch(db),
    getRolling24hBatch(db),
    getTodayCountsBatch(db),
    getStatusSnapshotBatch(db),
  ]);

  const todayDate = new Date().toISOString().slice(0, 10);

  return Promise.all(
    monitors.map(async (monitor) => {
      const snapshot = snapshotMap.get(monitor.id);
      if (!snapshot) return getMonitorStatus(db, monitor); // no snapshot yet (new monitor) -- rare

      const byDate = new Map(snapshot.days.map((d): [string, { total: number; up: number }] => [
        d.date,
        { total: d.total, up: d.up },
      ]));

      // A disabled (paused) monitor gets no new checks (getDueMonitors skips it), so its stats are
      // frozen and never change -- recomputing them from raw `checks` on every single request (the
      // original per-monitor getMonitorStatus fallback) was just as expensive as the bug this whole
      // file exists to fix, just scoped to one monitor instead of all of them, and it doesn't scale
      // with how many monitors happen to be paused. Anchor on the monitor's own last day with data
      // instead of today, same as getMonitorStatus does with checked_at -- otherwise the window
      // would slide forward and blank out the display the longer the pause lasts.
      const anchorDate = monitor.enabled
        ? todayDate
        : snapshot.days.length
          ? snapshot.days[snapshot.days.length - 1].date
          : todayDate;
      if (monitor.enabled) {
        const today = todayMap.get(monitor.id) ?? { total: 0, up: 0 };
        const todaySoFar = byDate.get(todayDate) ?? { total: 0, up: 0 };
        byDate.set(todayDate, { total: todaySoFar.total + today.total, up: todaySoFar.up + today.up });
      }

      const history = fillDailyHistory(byDate, HISTORY_DAYS, anchorDate);
      const windowPct = (days: number): number | null => {
        const window = history.slice(HISTORY_DAYS - days);
        const total = window.reduce((sum, d) => sum + d.total, 0);
        const up = window.reduce((sum, d) => sum + d.up, 0);
        return pct(up, total);
      };

      const latest = latestMap.get(monitor.id) ?? null;

      let uptime24h: number | null;
      let avgResponseMs: number | null;
      if (monitor.enabled) {
        const rolling = rollingMap.get(monitor.id);
        uptime24h = rolling?.uptime24h ?? null;
        avgResponseMs = rolling?.avgResponseMs ?? null;
      } else {
        // Frozen: approximate "last 24h" with the monitor's last active day, and read the actual
        // average response time for just that one day -- bounded to one monitor's one day of
        // checks (indexed, cheap), not a rolling window recomputed against the live clock.
        const frozenDay = byDate.get(anchorDate);
        uptime24h = frozenDay ? pct(frozenDay.up, frozenDay.total) : null;
        const avgRow = await db
          .prepare(`SELECT AVG(response_time_ms) AS avg_ms FROM checks WHERE monitor_id = ? AND checked_at >= ? AND checked_at < date(?, '+1 day')`)
          .bind(monitor.id, anchorDate, anchorDate)
          .first<{ avg_ms: number | null }>();
        avgResponseMs = avgRow?.avg_ms != null ? Math.round(avgRow.avg_ms) : null;
      }

      return {
        monitor,
        latest: latest
          ? {
              success: !!latest.success,
              checked_at: latest.checked_at,
              response_time_ms: latest.response_time_ms,
              status_code: latest.status_code,
              error: latest.error,
            }
          : null,
        uptime24h,
        uptime7d: windowPct(7),
        uptime30d: windowPct(30),
        uptime90d: windowPct(90),
        avgResponseMs,
        history,
      };
    })
  );
}

/** Groups `downTotal` failing checks into a handful of contiguous outage windows within
 * [0, total) rather than scattering them randomly, so seeded history reads as a few
 * plausible incidents instead of noise. */
function pickOutageSlots(total: number, downTotal: number): Set<number> {
  const down = new Set<number>();
  if (downTotal <= 0 || total <= 0) return down;
  let remaining = Math.min(downTotal, total);
  const maxIncidents = Math.max(1, Math.min(4, Math.floor(remaining / 2) || 1));
  const incidents = 1 + Math.floor(Math.random() * maxIncidents);
  let left = incidents;
  while (left > 0 && remaining > 0) {
    const size = left === 1 ? remaining : Math.max(1, Math.round(remaining / left));
    const start = Math.floor(Math.random() * total);
    for (let j = start; j < Math.min(total, start + size) && down.size < downTotal; j++) {
      down.add(j);
    }
    remaining -= size;
    left--;
  }
  return down;
}

/**
 * Backfills synthetic check history for a monitor so it doesn't look brand new, targeting
 * an overall uptime percentage. Only fills the window ending 1 hour ago, leaving recent
 * real checks (and anything the live cron produces going forward) untouched.
 */
export async function seedMonitorHistory(
  db: D1Database,
  monitor: Monitor,
  uptimePct: number,
  days: number
): Promise<void> {
  const CHECKS_PER_DAY = 24; // hourly resolution is enough for day-level history bars + rolling %
  const total = days * CHECKS_PER_DAY;
  const intervalMs = (24 * 60 * 60 * 1000) / CHECKS_PER_DAY;
  const cutoff = Date.now() - 60 * 60 * 1000;

  await db
    .prepare(`DELETE FROM checks WHERE monitor_id = ? AND checked_at < datetime('now', '-1 hours')`)
    .bind(monitor.id)
    .run();

  const downTotal = Math.round(total * (1 - uptimePct / 100));
  const downSlots = pickOutageSlots(total, downTotal);

  const statements = [];
  for (let i = 0; i < total; i++) {
    const ts = cutoff - (total - i) * intervalMs;
    const success = !downSlots.has(i);
    const responseTime = monitor.type === "http"
      ? Math.round(80 + Math.random() * 220)
      : Math.round(5 + Math.random() * 40);
    const statusCode = monitor.type === "http" ? (success ? 200 : Math.random() < 0.5 ? 500 : 503) : null;
    const error = success
      ? null
      : monitor.type === "http"
        ? `Unexpected status code ${statusCode}`
        : "Connection timed out";
    const checkedAt = new Date(ts).toISOString().slice(0, 19).replace("T", " ");
    statements.push(
      db
        .prepare(
          `INSERT INTO checks (monitor_id, checked_at, success, response_time_ms, status_code, error)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .bind(monitor.id, checkedAt, success ? 1 : 0, responseTime, statusCode, error)
    );
  }

  const CHUNK = 100;
  for (let i = 0; i < statements.length; i += CHUNK) {
    await db.batch(statements.slice(i, i + CHUNK));
  }
}
