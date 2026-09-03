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

/** Monitors that are enabled and whose check interval has elapsed since their last check. */
export async function getDueMonitors(db: D1Database): Promise<Monitor[]> {
  const { results } = await db
    .prepare(
      `SELECT m.* FROM monitors m
       LEFT JOIN (
         SELECT monitor_id, MAX(checked_at) AS last_checked
         FROM checks GROUP BY monitor_id
       ) c ON c.monitor_id = m.id
       WHERE m.enabled = 1
         AND (c.last_checked IS NULL OR c.last_checked <= datetime('now', '-' || m.interval_minutes || ' minutes'))`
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

/** Latest recorded check for every monitor in one pass, instead of one query per monitor. */
async function getLatestChecksBatch(db: D1Database): Promise<Map<number, LatestCheckRow>> {
  const { results } = await db
    .prepare(
      `SELECT c.monitor_id, c.success, c.checked_at, c.response_time_ms, c.status_code, c.error
       FROM checks c
       JOIN (SELECT monitor_id, MAX(id) AS max_id FROM checks GROUP BY monitor_id) latest
         ON latest.monitor_id = c.monitor_id AND latest.max_id = c.id`
    )
    .all<LatestCheckRow>();
  return new Map((results ?? []).map((r) => [r.monitor_id, r]));
}

interface UptimeAggregate {
  uptime24h: number | null;
  uptime7d: number | null;
  uptime30d: number | null;
  uptime90d: number | null;
  avgResponseMs: number | null;
}

function pct(up: number | null, total: number | null): number | null {
  if (!total) return null;
  return Math.round(((up ?? 0) / total) * 10000) / 100;
}

/** Uptime %/avg-response for every monitor, anchored on "now", in one pass over `checks`.
 * Only valid for enabled monitors — paused monitors freeze their anchor on their last check
 * (see the comment in getMonitorStatus), so they're handled separately by the caller. */
async function getUptimeAggregatesBatch(db: D1Database): Promise<Map<number, UptimeAggregate>> {
  const { results } = await db
    .prepare(
      `SELECT
         monitor_id,
         SUM(CASE WHEN checked_at >= datetime('now', '-24 hours') THEN 1 ELSE 0 END) AS total_24h,
         SUM(CASE WHEN checked_at >= datetime('now', '-24 hours') THEN success ELSE 0 END) AS up_24h,
         SUM(CASE WHEN checked_at >= datetime('now', '-168 hours') THEN 1 ELSE 0 END) AS total_7d,
         SUM(CASE WHEN checked_at >= datetime('now', '-168 hours') THEN success ELSE 0 END) AS up_7d,
         SUM(CASE WHEN checked_at >= datetime('now', '-720 hours') THEN 1 ELSE 0 END) AS total_30d,
         SUM(CASE WHEN checked_at >= datetime('now', '-720 hours') THEN success ELSE 0 END) AS up_30d,
         SUM(CASE WHEN checked_at >= datetime('now', '-2160 hours') THEN 1 ELSE 0 END) AS total_90d,
         SUM(CASE WHEN checked_at >= datetime('now', '-2160 hours') THEN success ELSE 0 END) AS up_90d,
         SUM(CASE WHEN checked_at >= datetime('now', '-24 hours') AND response_time_ms IS NOT NULL THEN response_time_ms ELSE 0 END) AS resp_sum_24h,
         SUM(CASE WHEN checked_at >= datetime('now', '-24 hours') AND response_time_ms IS NOT NULL THEN 1 ELSE 0 END) AS resp_cnt_24h
       FROM checks
       WHERE checked_at >= datetime('now', '-2160 hours')
       GROUP BY monitor_id`
    )
    .all<{
      monitor_id: number;
      total_24h: number; up_24h: number;
      total_7d: number; up_7d: number;
      total_30d: number; up_30d: number;
      total_90d: number; up_90d: number;
      resp_sum_24h: number; resp_cnt_24h: number;
    }>();

  const map = new Map<number, UptimeAggregate>();
  for (const r of results ?? []) {
    map.set(r.monitor_id, {
      uptime24h: pct(r.up_24h, r.total_24h),
      uptime7d: pct(r.up_7d, r.total_7d),
      uptime30d: pct(r.up_30d, r.total_30d),
      uptime90d: pct(r.up_90d, r.total_90d),
      avgResponseMs: r.resp_cnt_24h > 0 ? Math.round(r.resp_sum_24h / r.resp_cnt_24h) : null,
    });
  }
  return map;
}

/** Daily history for every monitor, anchored on "now", in one pass over `checks`. Only valid
 * for enabled monitors — see getUptimeAggregatesBatch. */
async function getDailyHistoryBatch(
  db: D1Database,
  days: number
): Promise<Map<number, Map<string, { total: number; up: number }>>> {
  const { results } = await db
    .prepare(
      `SELECT monitor_id, date(checked_at) AS date, COUNT(*) AS total, SUM(success) AS up
       FROM checks
       WHERE checked_at >= datetime('now', '-' || ? || ' days')
       GROUP BY monitor_id, date(checked_at)`
    )
    .bind(days)
    .all<{ monitor_id: number; date: string; total: number; up: number }>();

  const map = new Map<number, Map<string, { total: number; up: number }>>();
  for (const r of results ?? []) {
    if (!map.has(r.monitor_id)) map.set(r.monitor_id, new Map());
    map.get(r.monitor_id)!.set(r.date, { total: r.total, up: r.up });
  }
  return map;
}

function fillDailyHistory(
  byDate: Map<string, { total: number; up: number }>,
  days: number
): DailyHistoryEntry[] {
  const history: DailyHistoryEntry[] = [];
  const referenceDate = new Date();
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
 * Status for every monitor in a fixed number of queries regardless of monitor count. Enabled
 * monitors share a single "now" anchor and are served entirely from three batched queries; paused
 * monitors need their own frozen anchor (their last check time — see getMonitorStatus) and fall
 * back to the original per-monitor queries, but there are normally only a handful of those.
 */
export async function getAllMonitorStatuses(db: D1Database): Promise<MonitorStatus[]> {
  const monitors = await listMonitors(db);
  if (monitors.length === 0) return [];

  const [latestMap, aggMap, historyMap] = await Promise.all([
    getLatestChecksBatch(db),
    getUptimeAggregatesBatch(db),
    getDailyHistoryBatch(db, HISTORY_DAYS),
  ]);

  return Promise.all(
    monitors.map(async (monitor) => {
      if (!monitor.enabled) return getMonitorStatus(db, monitor);

      const latest = latestMap.get(monitor.id) ?? null;
      const agg = aggMap.get(monitor.id);
      const history = fillDailyHistory(historyMap.get(monitor.id) ?? new Map(), HISTORY_DAYS);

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
        uptime24h: agg?.uptime24h ?? null,
        uptime7d: agg?.uptime7d ?? null,
        uptime30d: agg?.uptime30d ?? null,
        uptime90d: agg?.uptime90d ?? null,
        avgResponseMs: agg?.avgResponseMs ?? null,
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
