import { Hono, type Context } from "hono";
import {
  clearIgnoredIfUp,
  createMonitor,
  deleteMonitor,
  getAllMonitorStatuses,
  getDueMonitors,
  getLastCheckSuccess,
  getMonitor,
  insertCheck,
  listMonitors,
  pruneOldChecks,
  advanceStatusSnapshot,
  getLatestHostStatuses,
  seedMonitorHistory,
  setIgnored,
  toPublicStatus,
  updateMonitor,
  type MonitorInput,
} from "./db";
import { runCheck } from "./checks";
import { sendMonitorAlert } from "./email";
import { requireAdmin } from "./auth";
import { renderStatusPage } from "./render/status";
import { renderAdminPage } from "./render/admin";

export interface Env {
  DB: D1Database;
  ADMIN_TOKEN: string;
  EMAIL: SendEmail;
}

const app = new Hono<{ Bindings: Env }>();

function normalizeTags(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const tags = input
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
  return tags.length ? tags.join(",") : null;
}

function filterByTag<T extends { tags: string[] }>(items: T[], tag: string | null): T[] {
  if (!tag) return items;
  return items.filter((i) => i.tags.some((t) => t.toLowerCase() === tag));
}

function validateMonitorInput(body: any): { error: string } | { value: MonitorInput } {
  if (!body || typeof body !== "object") return { error: "Invalid body" };
  if (typeof body.name !== "string" || !body.name.trim()) return { error: "name is required" };
  if (body.type !== "http" && body.type !== "tcp") return { error: "type must be 'http' or 'tcp'" };
  if (typeof body.target !== "string" || !body.target.trim()) return { error: "target is required" };
  if (body.type === "tcp" && (!Number.isInteger(body.port) || body.port <= 0 || body.port > 65535)) {
    return { error: "a valid port (1-65535) is required for tcp monitors" };
  }
  return {
    value: {
      name: body.name.trim(),
      type: body.type,
      target: body.target.trim(),
      port: body.type === "tcp" ? body.port : null,
      interval_minutes: Number.isFinite(body.interval_minutes) && body.interval_minutes >= 1 ? body.interval_minutes : 5,
      timeout_ms: Number.isFinite(body.timeout_ms) && body.timeout_ms >= 500 ? body.timeout_ms : 10000,
      expected_status_min: Number.isFinite(body.expected_status_min) ? body.expected_status_min : 200,
      expected_status_max: Number.isFinite(body.expected_status_max) ? body.expected_status_max : 399,
      expected_body:
        body.type === "http" && typeof body.expected_body === "string" && body.expected_body.trim()
          ? body.expected_body.trim()
          : null,
      tags: normalizeTags(body.tags),
      enabled: body.enabled !== false,
      email_alerts: body.email_alerts === true,
      sort_order: Number.isFinite(body.sort_order) ? body.sort_order : 0,
    },
  };
}

/** Finds the tag's original casing (as typed in the admin UI) among the filtered monitors,
 * since the tag query param itself is lowercased for case-insensitive matching. */
function tagDisplayName<T extends { tags: string[] }>(items: T[], tag: string): string | null {
  for (const item of items) {
    const match = item.tags.find((t) => t.toLowerCase() === tag);
    if (match) return match;
  }
  return null;
}

// defunct.stream gets an extra branded stylesheet layered on top of the default Bootstrap
// theme; any other host (e.g. the *.workers.dev domain) renders unstyled beyond Bootstrap.
const DEFUNCT_STREAM_CSS = "https://defunct.space/assets/style.css";
function extraCssFor(c: { req: { header(name: string): string | undefined } }): string | null {
  const host = c.req.header("host") || "";
  return host === "defunct.stream" || host.endsWith(".defunct.stream") ? DEFUNCT_STREAM_CSS : null;
}

// Stats only actually change once per cron tick (see the `crons` trigger in wrangler.toml), so
// there's no point recomputing them on every hit to these two public, cacheable-by-URL routes.
// Edge-caching them means most requests never invoke the Worker (let alone D1) at all, which is
// what actually keeps CPU time down under real traffic — see CLAUDE.md for the incident this
// fixed. Kept well under the 1-minute cron interval so the page never looks more than one tick
// (plus this) stale.
const STATUS_CACHE_TTL_SECONDS = 30;

async function withEdgeCache(c: Context<{ Bindings: Env }>, build: () => Promise<Response>): Promise<Response> {
  const cache = caches.default;
  const cacheKey = new Request(c.req.url, c.req.raw);
  const cached = await cache.match(cacheKey);
  if (cached) return cached;

  const response = await build();
  response.headers.set("Cache-Control", `public, max-age=${STATUS_CACHE_TTL_SECONDS}`);
  c.executionCtx.waitUntil(cache.put(cacheKey, response.clone()));
  return response;
}

app.get("/", async (c) =>
  withEdgeCache(c, async () => {
    const tag = c.req.query("tag")?.trim().toLowerCase() || null;
    const statuses = (await getAllMonitorStatuses(c.env.DB)).map(toPublicStatus);
    const filtered = filterByTag(statuses, tag);
    const title = tag ? `${tagDisplayName(filtered, tag) ?? tag} Uptimes` : "EnFoid Uptimes";
    return c.html(
      renderStatusPage(filtered, {
        title,
        activeTag: tag,
        hasAnyMonitors: statuses.length > 0,
        extraCss: extraCssFor(c),
      })
    );
  })
);

app.get("/admin", (c) => c.html(renderAdminPage({ extraCss: extraCssFor(c) })));

app.get("/api/status", async (c) =>
  withEdgeCache(c, async () => {
    const tag = c.req.query("tag")?.trim().toLowerCase() || null;
    const statuses = (await getAllMonitorStatuses(c.env.DB)).map(toPublicStatus);
    return c.json(filterByTag(statuses, tag));
  })
);

// Unauthenticated on purpose (for a simple internal dashboard fetch), but intentionally not
// linked from any UI or documented publicly. Unlike /api/status, includes the host/target.
// Returns only the last recorded check per monitor — no live uptime %/history computation.
app.get("/api/internal/hosts", async (c) => {
  const tag = c.req.query("tag")?.trim().toLowerCase() || null;
  const hosts = await getLatestHostStatuses(c.env.DB);
  return c.json(filterByTag(hosts, tag));
});

app.get("/api/monitors", requireAdmin, async (c) => {
  const monitors = await listMonitors(c.env.DB);
  return c.json(monitors);
});

app.post("/api/monitors", requireAdmin, async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = validateMonitorInput(body);
  if ("error" in parsed) return c.json({ error: parsed.error }, 400);
  const monitor = await createMonitor(c.env.DB, parsed.value);
  return c.json(monitor, 201);
});

app.put("/api/monitors/:id", requireAdmin, async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id)) return c.json({ error: "Invalid id" }, 400);
  const body = await c.req.json().catch(() => null);
  const parsed = validateMonitorInput(body);
  if ("error" in parsed) return c.json({ error: parsed.error }, 400);
  const monitor = await updateMonitor(c.env.DB, id, parsed.value);
  if (!monitor) return c.json({ error: "Not found" }, 404);
  return c.json(monitor);
});

app.delete("/api/monitors/:id", requireAdmin, async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id)) return c.json({ error: "Invalid id" }, 400);
  await deleteMonitor(c.env.DB, id);
  return c.body(null, 204);
});

app.post("/api/monitors/:id/ignore", requireAdmin, async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id)) return c.json({ error: "Invalid id" }, 400);
  const body = await c.req.json().catch(() => null);
  const ignored = body?.ignored !== false;
  const monitor = await setIgnored(c.env.DB, id, ignored);
  if (!monitor) return c.json({ error: "Not found" }, 404);
  return c.json(monitor);
});

app.post("/api/monitors/:id/seed-history", requireAdmin, async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id)) return c.json({ error: "Invalid id" }, 400);
  const monitor = await getMonitor(c.env.DB, id);
  if (!monitor) return c.json({ error: "Not found" }, 404);

  const body = await c.req.json().catch(() => null);
  const uptimePct = Number(body?.uptimePct);
  if (!Number.isFinite(uptimePct) || uptimePct < 0 || uptimePct > 100) {
    return c.json({ error: "uptimePct must be a number between 0 and 100" }, 400);
  }
  const days = Math.min(90, Math.max(1, Math.round(Number(body?.days) || 90)));

  await seedMonitorHistory(c.env.DB, monitor, uptimePct, days);
  return c.json({ ok: true });
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// A single failed check is often a transient blip between the Worker and the target rather than
// a real outage. Before recording a down transition (and firing an alert off it), re-run the
// check once after a short delay and trust that result instead. Only bother when the failure
// would actually flip the monitor's recorded state (previousSuccess !== false) -- re-verifying
// every failed check on an already-down monitor would just add wall time each tick for no
// benefit, since no alert fires and nothing about the recorded state changes either way. Workers
// only bill active CPU time, not time spent waiting on the delay/fetch, so this doesn't eat into
// the CPU limit -- it just makes this particular scheduled invocation take longer in wall time.
const RECHECK_DELAY_MS = 10_000;

async function runDueChecks(env: Env): Promise<void> {
  const due = await getDueMonitors(env.DB);
  await Promise.allSettled(
    due.map(async (monitor) => {
      const previousSuccess = await getLastCheckSuccess(env.DB, monitor.id);
      let result = await runCheck(monitor);
      if (!result.success && previousSuccess !== false) {
        console.log(`[recheck] monitor ${monitor.id} (${monitor.name}) first attempt failed: ${result.error}; rechecking in ${RECHECK_DELAY_MS}ms`);
        await sleep(RECHECK_DELAY_MS);
        result = await runCheck(monitor);
        console.log(
          `[recheck] monitor ${monitor.id} (${monitor.name}) recheck ${
            result.success ? "succeeded — suppressing down alert" : `still failing (${result.error}) — confirming down`
          }`
        );
      }
      await insertCheck(env.DB, monitor.id, result);
      if (result.success) await clearIgnoredIfUp(env.DB, monitor.id);

      // Only alert on an actual up/down transition (not every failed check while already down),
      // and only once the monitor has a prior check to compare against.
      if (monitor.email_alerts && previousSuccess !== null) {
        if (previousSuccess && !result.success) {
          await sendMonitorAlert(env.EMAIL, monitor, "down", result);
        } else if (!previousSuccess && result.success) {
          await sendMonitorAlert(env.EMAIL, monitor, "recovered", result);
        }
      }
    })
  );
  const now = new Date();
  // Pruning doesn't need minute-level precision -- retention is measured in days -- so only run
  // it once per hour rather than on every cron tick, on top of the cheaper per-monitor query in
  // pruneOldChecks itself.
  if (now.getUTCMinutes() === 0) {
    await pruneOldChecks(env.DB);
    // Every 6 hours. Monitors already rolled up through yesterday are skipped without reading
    // `checks`, so the extra runs are cheap and retry anything an earlier run missed.
    if (now.getUTCHours() % 6 === 0) await advanceStatusSnapshot(env.DB);
  }
}

export default {
  fetch: app.fetch,
  async scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(runDueChecks(env));
  },
};
