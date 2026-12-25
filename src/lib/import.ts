import { parseCsv } from "./csv-parse";
import { MAX_SLOW_THRESHOLD_MS } from "./monitor-types";
import type { IncidentImpact } from "./state";

/**
 * Reading other services' exports. Paste what UptimeRobot, Better Stack
 * or Statuspage hand out, or a plain CSV, and this turns it into rows the
 * import screen can show and the owner can tick. Nothing is written here.
 */

export type ImportSource =
  | "uptimerobot"
  | "betterstack"
  | "statuspage-components"
  | "statuspage-incidents"
  | "csv";

export const SOURCE_LABELS: Record<ImportSource, string> = {
  uptimerobot: "UptimeRobot",
  betterstack: "Better Stack",
  "statuspage-components": "Statuspage components",
  "statuspage-incidents": "Statuspage incidents",
  csv: "CSV",
};

/** A monitor as the form fields that would create it, plus a line for the table. */
export interface ImportedMonitor {
  key: string;
  fields: Record<string, string>;
  /** What the table shows: "HTTP https://..." */
  summary: string;
  /** Why it will not import as is, if so. */
  warning: string | null;
}

export interface ImportedIncident {
  key: string;
  kind: "incident" | "maintenance";
  title: string;
  impact: IncidentImpact;
  startedAt: number;
  endsAt: number | null;
  resolvedAt: number | null;
  updates: Array<{ status: string; body: string; createdAt: number }>;
}

export interface ImportResult {
  source: ImportSource;
  monitors: ImportedMonitor[];
  incidents: ImportedIncident[];
}

type Json = Record<string, unknown>;

const isObj = (v: unknown): v is Json =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const s = (v: unknown): string =>
  v === undefined || v === null ? "" : String(v);

function hostOf(url: string): string {
  // "db.example.com:5432" parses as a URL with scheme "db.example.com",
  // so only strings with "://" are trusted to the URL parser.
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
    try {
      return new URL(url).hostname;
    } catch {
      // Fall through to the plain split.
    }
  }
  return url
    .replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")
    .split("/")[0]
    .replace(/:\d+$/, "");
}

/** The port in "host:5432" or a URL, or "". */
function portOf(url: string): string {
  const match = /:(\d{1,5})(?:\/|$)/.exec(url.replace(/^[a-z]+:\/\//i, ""));
  return match ? match[1] : "";
}

function monitor(
  key: string,
  fields: Record<string, string>,
  warning: string | null = null,
): ImportedMonitor {
  const type = fields.type ?? "http";
  const target =
    type === "http"
      ? fields.url
      : type === "tcp"
        ? `${fields.host}:${fields.port}`
        : type === "heartbeat"
          ? `every ${fields.periodMinutes} min`
          : type === "component"
            ? "set by hand"
            : fields.host;
  return {
    key,
    fields,
    summary: `${type.toUpperCase()} ${target ?? ""}`.trim(),
    warning,
  };
}

// ---------------------------------------------------------------------------
// UptimeRobot: the API's getMonitors JSON, or the dashboard's CSV.

const UPTIMEROBOT_TYPES: Record<number, string> = {
  1: "http",
  2: "keyword",
  3: "ping",
  4: "tcp",
  5: "heartbeat",
};

function fromUptimeRobot(monitors: Json[]): ImportedMonitor[] {
  return monitors.map((m, i) => {
    const kind = UPTIMEROBOT_TYPES[Number(m.type)] ?? "http";
    const name = s(m.friendly_name) || s(m.url) || `Monitor ${i + 1}`;
    const url = s(m.url);
    const key = `ur-${s(m.id) || i}`;
    switch (kind) {
      case "keyword":
        return monitor(key, {
          name,
          type: "http",
          url,
          keyword: s(m.keyword_value),
          keywordMode: Number(m.keyword_type) === 2 ? "absent" : "present",
        });
      case "ping":
        return monitor(key, { name, type: "ping", host: hostOf(url) });
      case "tcp":
        return monitor(key, {
          name,
          type: "tcp",
          host: hostOf(url),
          port: s(m.port) || portOf(url),
        });
      case "heartbeat":
        return monitor(
          key,
          {
            name,
            type: "heartbeat",
            periodMinutes: String(
              Math.max(1, Math.round(Number(m.interval || 3600) / 60)),
            ),
            graceMinutes: "5",
          },
          "A heartbeat gets a new ping URL here; update the job that pings it.",
        );
      default:
        return monitor(key, { name, type: "http", url });
    }
  });
}

// ---------------------------------------------------------------------------
// Better Stack: the API's monitors JSON ({ data: [{ attributes }] }).

function fromBetterStack(items: Json[]): ImportedMonitor[] {
  return items.map((item, i) => {
    const a = isObj(item.attributes) ? item.attributes : item;
    const kind = s(a.monitor_type);
    const url = s(a.url);
    const name = s(a.pronounceable_name) || url || `Monitor ${i + 1}`;
    const key = `bs-${s(item.id) || i}`;
    // Better Stack allows thresholds past our check timeout; those are
    // clamped so the row imports instead of failing validation.
    const threshold = Number(a.response_time_threshold);
    const slow: Record<string, string> =
      a.response_time_threshold && Number.isFinite(threshold) && threshold > 0
        ? {
            slowThresholdMs: String(
              Math.min(Math.round(threshold), MAX_SLOW_THRESHOLD_MS),
            ),
          }
        : {};
    switch (kind) {
      case "keyword":
      case "keyword_absence":
        return monitor(key, {
          name,
          type: "http",
          url,
          keyword: s(a.required_keyword),
          keywordMode: kind === "keyword_absence" ? "absent" : "present",
          ...slow,
        });
      case "expected_status_code": {
        const codes = Array.isArray(a.expected_status_codes)
          ? a.expected_status_codes
          : [];
        return monitor(key, {
          name,
          type: "http",
          url,
          expectStatus: codes.length === 1 ? s(codes[0]) : "",
          ...slow,
        });
      }
      case "ping":
        return monitor(key, { name, type: "ping", host: hostOf(url) });
      case "tcp":
      case "udp":
      case "smtp":
      case "pop":
      case "imap":
        return monitor(
          key,
          {
            name,
            type: "tcp",
            host: hostOf(url),
            port: s(a.port),
          },
          kind === "udp" ? "UDP is checked as a TCP connection here." : null,
        );
      case "dns":
        return monitor(key, {
          name,
          type: "dns",
          host: hostOf(url),
          dnsType: "A",
        });
      case "playwright":
        return monitor(
          key,
          { name, type: "http", url: url || "https://" },
          "Browser checks are not supported; this becomes a plain HTTP check of the URL.",
        );
      default:
        return monitor(key, { name, type: "http", url, ...slow });
    }
  });
}

// ---------------------------------------------------------------------------
// Statuspage: components (with groups) and incidents, from the API.

const STATUSPAGE_STATUS: Record<string, string> = {
  operational: "up",
  degraded_performance: "slow",
  partial_outage: "down",
  major_outage: "down",
  under_maintenance: "up",
};

function fromStatuspageComponents(items: Json[]): ImportedMonitor[] {
  const groups = new Map(
    items.filter((c) => c.group === true).map((c) => [s(c.id), s(c.name)]),
  );
  return items
    .filter((c) => c.group !== true)
    .map((c, i) => {
      const name = s(c.name) || `Component ${i + 1}`;
      const groupName = groups.get(s(c.group_id)) ?? "";
      const state = STATUSPAGE_STATUS[s(c.status)] ?? "up";
      return monitor(
        `sp-${s(c.id) || i}`,
        { name, type: "component", groupName, componentState: state },
        null,
      );
    });
}

const STATUSPAGE_IMPACT: Record<string, IncidentImpact> = {
  none: "none",
  minor: "degraded",
  major: "partial",
  critical: "major",
};

const STATUSPAGE_INCIDENT_STATUS: Record<string, string> = {
  investigating: "investigating",
  identified: "identified",
  monitoring: "monitoring",
  resolved: "resolved",
  postmortem: "resolved",
  scheduled: "scheduled",
  in_progress: "in-progress",
  verifying: "in-progress",
  completed: "completed",
};

function fromStatuspageIncidents(items: Json[]): ImportedIncident[] {
  return items
    .map((inc, i): ImportedIncident | null => {
      const startedAt = Date.parse(
        s(inc.scheduled_for) || s(inc.created_at) || s(inc.started_at),
      );
      if (!Number.isFinite(startedAt)) return null;
      const maintenance =
        inc.scheduled_for !== undefined && inc.scheduled_for !== null;
      const resolved = Date.parse(s(inc.resolved_at));
      const scheduledUntil = Date.parse(s(inc.scheduled_until));
      const updates = (
        Array.isArray(inc.incident_updates) ? inc.incident_updates : []
      )
        .filter(isObj)
        .map((u) => ({
          status:
            STATUSPAGE_INCIDENT_STATUS[s(u.status)] ??
            (s(u.status) || "investigating"),
          body: s(u.body),
          createdAt: Date.parse(s(u.created_at)),
        }))
        .filter((u) => Number.isFinite(u.createdAt) && u.body !== "")
        .sort((a, b) => a.createdAt - b.createdAt);
      return {
        key: `spi-${s(inc.id) || i}`,
        kind: maintenance ? "maintenance" : "incident",
        title: s(inc.name) || `Incident ${i + 1}`,
        impact: maintenance
          ? "none"
          : (STATUSPAGE_IMPACT[s(inc.impact)] ?? "partial"),
        startedAt,
        endsAt:
          maintenance && Number.isFinite(scheduledUntil)
            ? scheduledUntil
            : null,
        resolvedAt: Number.isFinite(resolved)
          ? resolved
          : maintenance && Number.isFinite(scheduledUntil)
            ? scheduledUntil
            : null,
        updates,
      };
    })
    .filter((v): v is ImportedIncident => v !== null);
}

// ---------------------------------------------------------------------------
// CSV: a header row naming at least a URL column.

function fromCsv(text: string): ImportedMonitor[] | null {
  const rows = parseCsv(text);
  if (rows.length < 2) return null;
  const header = rows[0].map((h) => h.trim().toLowerCase());
  const col = (...names: string[]) =>
    header.findIndex((h) => names.some((n) => h === n || h.includes(n)));
  const urlCol = col("url", "address", "target");
  if (urlCol < 0) return null;
  const nameCol = col("friendly name", "name", "title");
  const typeCol = col("type");
  const portCol = col("port");
  const keywordCol = col("keyword");
  return rows.slice(1).map((r, i) => {
    const url = (r[urlCol] ?? "").trim();
    const name =
      (nameCol >= 0 ? r[nameCol] : "")?.trim() || url || `Row ${i + 1}`;
    const type = (typeCol >= 0 ? r[typeCol] : "")?.trim().toLowerCase() ?? "";
    const key = `csv-${i}`;
    if (/ping/.test(type))
      return monitor(key, { name, type: "ping", host: hostOf(url) });
    if (/port|tcp/.test(type))
      return monitor(key, {
        name,
        type: "tcp",
        host: hostOf(url),
        port: (portCol >= 0 ? r[portCol] : "")?.trim() || portOf(url),
      });
    const keyword = keywordCol >= 0 ? (r[keywordCol] ?? "").trim() : "";
    return monitor(key, {
      name,
      type: "http",
      url: /^https?:\/\//i.test(url) ? url : `https://${url}`,
      ...(keyword ? { keyword } : {}),
    });
  });
}

// ---------------------------------------------------------------------------

/** Reads pasted text and says what it is and what it holds. */
export function parseImport(text: string): ImportResult | { error: string } {
  const trimmed = text.trim();
  if (trimmed === "") return { error: "Paste an export first." };
  let json: unknown = null;
  try {
    json = JSON.parse(trimmed);
  } catch {
    json = null;
  }
  if (json !== null) {
    const root = isObj(json) ? json : {};
    const arr = Array.isArray(json) ? json : null;
    if (
      Array.isArray(root.monitors) &&
      root.monitors.some((m) => isObj(m) && "friendly_name" in m)
    )
      return {
        source: "uptimerobot",
        monitors: fromUptimeRobot(root.monitors.filter(isObj)),
        incidents: [],
      };
    if (
      Array.isArray(root.data) &&
      root.data.some(
        (m) =>
          isObj(m) && isObj(m.attributes) && "monitor_type" in m.attributes,
      )
    )
      return {
        source: "betterstack",
        monitors: fromBetterStack(root.data.filter(isObj)),
        incidents: [],
      };
    const items =
      arr ??
      (Array.isArray(root.components)
        ? root.components
        : Array.isArray(root.incidents)
          ? root.incidents
          : null);
    if (items) {
      const objs = items.filter(isObj);
      if (objs.some((o) => Array.isArray(o.incident_updates) || "impact" in o))
        return {
          source: "statuspage-incidents",
          monitors: [],
          incidents: fromStatuspageIncidents(objs),
        };
      if (
        objs.some(
          (o) =>
            "group_id" in o ||
            "showcase" in o ||
            (o.status !== undefined && o.name !== undefined),
        )
      )
        return {
          source: "statuspage-components",
          monitors: fromStatuspageComponents(objs),
          incidents: [],
        };
      if (objs.some((o) => "friendly_name" in o))
        return {
          source: "uptimerobot",
          monitors: fromUptimeRobot(objs),
          incidents: [],
        };
    }
    return { error: "That JSON is not an export this import understands." };
  }
  const csv = fromCsv(trimmed);
  if (csv) return { source: "csv", monitors: csv, incidents: [] };
  return {
    error:
      "Could not read that. Paste UptimeRobot or Better Stack monitors as JSON, Statuspage components or incidents as JSON, or a CSV with a URL column.",
  };
}

export const MAX_IMPORT_ROWS = 500;

const IMPACTS = new Set<string>(["none", "degraded", "partial", "major"]);

/**
 * Re-reads the rows the browser sends back in the second step. They came
 * from parseImport a moment ago, but they crossed the wire, so only rows
 * of the right shape survive, and at most MAX_IMPORT_ROWS of them.
 */
export function readMonitorSelection(value: unknown): ImportedMonitor[] | null {
  if (!Array.isArray(value)) return null;
  const out: ImportedMonitor[] = [];
  for (const row of value.slice(0, MAX_IMPORT_ROWS)) {
    if (!isObj(row) || typeof row.key !== "string" || !isObj(row.fields))
      continue;
    const fields: Record<string, string> = {};
    for (const [k, v] of Object.entries(row.fields))
      if (typeof v === "string" && /^[a-zA-Z]+$/.test(k))
        fields[k] = v.slice(0, 4000);
    if (typeof fields.name !== "string") continue;
    out.push({
      key: row.key,
      fields,
      summary: typeof row.summary === "string" ? row.summary : "",
      warning: typeof row.warning === "string" ? row.warning : null,
    });
  }
  return out;
}

export function readIncidentSelection(
  value: unknown,
): ImportedIncident[] | null {
  if (!Array.isArray(value)) return null;
  const out: ImportedIncident[] = [];
  for (const row of value.slice(0, MAX_IMPORT_ROWS)) {
    if (
      !isObj(row) ||
      typeof row.key !== "string" ||
      typeof row.title !== "string"
    )
      continue;
    if (typeof row.startedAt !== "number" || !Number.isFinite(row.startedAt))
      continue;
    const kind = row.kind === "maintenance" ? "maintenance" : "incident";
    const impact =
      typeof row.impact === "string" && IMPACTS.has(row.impact)
        ? (row.impact as IncidentImpact)
        : "none";
    const num = (v: unknown) =>
      typeof v === "number" && Number.isFinite(v) ? v : null;
    const updates = (Array.isArray(row.updates) ? row.updates : [])
      .filter(isObj)
      .filter(
        (u) =>
          typeof u.body === "string" &&
          typeof u.createdAt === "number" &&
          Number.isFinite(u.createdAt),
      )
      .slice(0, 200)
      .map((u) => ({
        status:
          typeof u.status === "string" ? u.status.slice(0, 40) : "resolved",
        body: String(u.body).slice(0, 4000),
        createdAt: Number(u.createdAt),
      }));
    out.push({
      key: row.key,
      kind,
      title: row.title.slice(0, 120),
      impact,
      startedAt: row.startedAt,
      endsAt: num(row.endsAt),
      resolvedAt: num(row.resolvedAt),
      updates,
    });
  }
  return out;
}
