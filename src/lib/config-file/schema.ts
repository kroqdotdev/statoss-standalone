import { z } from "zod";
import { isTimezone } from "../format";
import {
  DNS_TYPES,
  headerValueError,
  isHeaderName,
  MAX_SLOW_THRESHOLD_MS,
  METHODS,
} from "../monitor-types";
import { readCustomCss, readFooterLinks } from "../page-customization";
import { CADENCES, longestWindow } from "../repeats";
import { isSettingKey, readSetting } from "../settings";
import { normalizeVendorUrl } from "../vendor-catalog";
import { ConfigError, type Source } from "./source";

/**
 * What config.yaml may say. Every key of the standalone releases before the
 * dashboard (0.5 and older) is read as it was; `settings`, `admin`,
 * `probers`, `pages` and a few keys of a page are new. A key nobody knows
 * is warned about and passed over, never an error.
 */

/** The dashboard's own reader for a field, as a step of the schema. */
function taken<In, Out>(
  read: (given: In) => { value: Out } | { error: string },
) {
  return (given: In, ctx: z.RefinementCtx): Out => {
    const result = read(given);
    if ("value" in result) return result.value;
    ctx.addIssue({ code: "custom", message: result.error });
    return z.NEVER;
  };
}

/**
 * A moment in time from YAML: an ISO 8601 string, a date and time without
 * a zone (read as UTC), or a Date if the parser made one.
 */
export function parseTimestamp(value: unknown): number | null {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value !== "string") return null;
  const text = value.trim();
  const bare = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2})(?::(\d{2}))?)?$/.exec(
    text,
  );
  const ms = Date.parse(
    bare ? `${bare[1]}T${bare[2] ?? "00:00"}:${bare[3] ?? "00"}Z` : text,
  );
  return Number.isFinite(ms) ? ms : null;
}

export const timestamp = z.unknown().transform((value, ctx) => {
  const ms = parseTimestamp(value);
  if (ms !== null) return ms;
  ctx.addIssue({
    code: "custom",
    message: `"${String(value)}" is not a date and time. Write it like 2026-09-20T01:00:00Z.`,
  });
  return z.NEVER;
});

/** A day on the calendar, like 2027-03-31, kept as written. */
const day = z.unknown().transform((value, ctx) => {
  const text =
    value instanceof Date
      ? value.toISOString().slice(0, 10)
      : String(value).trim();
  const ms = /^\d{4}-\d{2}-\d{2}$/.test(text)
    ? Date.parse(`${text}T00:00:00Z`)
    : NaN;
  if (Number.isFinite(ms) && new Date(ms).toISOString().startsWith(text))
    return text;
  ctx.addIssue({
    code: "custom",
    message: `"${String(value)}" is not a date. Write it like 2027-03-31.`,
  });
  return z.NEVER;
});

/** "checkpoints" is what the first releases called monitors. */
export function monitorsFromCheckpoints(value: unknown): unknown {
  if (!isObject(value) || !("checkpoints" in value) || "monitors" in value)
    return value;
  const { checkpoints, ...rest } = value;
  return { ...rest, monitors: checkpoints };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const text = z.string().min(1);
const secretKey = z
  .string()
  .regex(
    /^[A-Za-z0-9_-]{8,}$/,
    "must be at least 8 letters, digits, dashes or underscores",
  );

// ---------------------------------------------------------------------------
// Monitors

/** The kinds a file can ask for; a component has a list of its own. */
const TYPES = [
  "http",
  "tcp",
  "dns",
  "ping",
  "certificate",
  "domain",
  "heartbeat",
] as const;
type FileType = (typeof TYPES)[number];

/** Which fields each type reads, besides name, type, group and intervalSeconds. */
const TYPE_FIELDS: Record<FileType, string[]> = {
  http: [
    "url",
    "method",
    "headers",
    "body",
    "expectStatus",
    "keyword",
    "keywordMode",
    "slowThresholdMs",
    "region",
  ],
  tcp: ["host", "port", "keyword", "slowThresholdMs", "region"],
  dns: ["host", "record", "expect", "slowThresholdMs", "region"],
  ping: ["host", "slowThresholdMs", "region"],
  certificate: ["host", "port", "warnDays", "region"],
  domain: ["host", "warnDays", "region"],
  heartbeat: ["token"],
};

const HOSTNAME = /^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$|^[0-9A-Fa-f:]+$/;

const monitorShape = z.object({
  name: text,
  type: z.enum(TYPES).default("http"),
  url: z.url({ protocol: /^https?$/ }).optional(),
  host: z.string().regex(HOSTNAME, "must be a hostname").optional(),
  port: z.number().int().min(1).max(65535).optional(),
  record: z.enum(DNS_TYPES as [string, ...string[]]).optional(),
  expect: text.optional(),
  warnDays: z.number().int().min(0).max(365).optional(),
  token: secretKey.optional(),
  intervalSeconds: z.number().int().min(10).optional(),
  group: text.optional(),
  method: z.enum(METHODS).optional(),
  // Trimmed as fetch would trim it: a value written as a YAML block ends in
  // a line break.
  headers: z.record(text, z.string().trim()).optional(),
  body: z.string().optional(),
  expectStatus: z.number().int().min(100).max(599).optional(),
  keyword: text.optional(),
  keywordMode: z.enum(["present", "absent"]).optional(),
  slowThresholdMs: z
    .number()
    .int()
    .min(1)
    .max(MAX_SLOW_THRESHOLD_MS)
    .optional(),
  /** Checked from this region alone. */
  region: text.optional(),
});

const monitorSchema = monitorShape.superRefine((m, ctx) => {
  const fail = (path: string, message: string) =>
    ctx.addIssue({ code: "custom", path: [path], message });
  const allowed = TYPE_FIELDS[m.type];
  for (const field of new Set(Object.values(TYPE_FIELDS).flat()))
    if (
      !allowed.includes(field) &&
      (m as Record<string, unknown>)[field] !== undefined
    )
      fail(field, `a ${m.type} monitor takes no ${field}`);
  if (m.type === "http" && m.url === undefined)
    fail("url", "an http monitor needs a url");
  if (allowed.includes("host") && m.host === undefined)
    fail("host", `a ${m.type} monitor needs a host`);
  if (m.type === "tcp" && m.port === undefined)
    fail("port", "a tcp monitor needs a port");
  if (m.type === "heartbeat" && m.token === undefined)
    fail("token", "a heartbeat monitor needs a token");
  for (const [header, value] of Object.entries(m.headers ?? {})) {
    if (!isHeaderName(header))
      fail(
        "headers",
        `the header name "${header}" can only have letters, digits and dashes`,
      );
    else {
      const problem = headerValueError(header, value);
      if (problem) fail("headers", problem);
    }
  }
});

const COMPONENT_STATES = [
  "operational",
  "degraded",
  "partial",
  "major",
] as const;

const componentShape = z.object({
  name: text,
  group: text.optional(),
  description: text.optional(),
  state: z.enum(COMPONENT_STATES).optional(),
  vendor: z
    .string()
    .transform((given, ctx) => {
      const url = normalizeVendorUrl(given);
      if (url !== null) return url;
      ctx.addIssue({
        code: "custom",
        message: "must be the address of a vendor's status page",
      });
      return z.NEVER;
    })
    .optional(),
  part: text.optional(),
});

const componentSchema = componentShape.refine(
  (c) => c.part === undefined || c.vendor !== undefined,
  { message: "part needs a vendor", path: ["part"] },
);

// ---------------------------------------------------------------------------
// Alerts

export type Destination =
  | { email: string }
  | { slack: string }
  | { discord: string }
  | { webhook: string; secret: string }
  | { pagerduty: string }
  | { opsgenie: string; region?: "us" | "eu" }
  | { ntfy: string; token?: string }
  | { telegram: string; token: string }
  | { pushover: string; token: string; emergency?: boolean }
  | { teams: string };

const DESTINATION_HELP =
  "a destination is one of: email: <address>, slack: <webhook url>, discord: <webhook url>, webhook: <url> with secret: <text>, pagerduty: <integration key>, opsgenie: <api key>, ntfy: <topic url>, telegram: <chat id> with token: <bot token>, pushover: <user key> with token: <app token>, or teams: <workflow url>";

const httpUrl = (message: string) =>
  z.url({ protocol: /^https?$/, error: message });
const trimmed = (message: string) =>
  z.string({ error: message }).trim().min(1, message);
const PUSHOVER_KEY = /^[A-Za-z0-9]{30}$/;

/** One strict object for each kind: a key too many is an error, as before. */
const DESTINATIONS: Record<string, z.ZodType<Destination>> = {
  email: z.strictObject({
    email: trimmed("email must be an address and nothing else"),
  }),
  slack: z.strictObject({
    slack: httpUrl("slack must be a Slack incoming webhook URL"),
  }),
  discord: z.strictObject({
    discord: httpUrl("discord must be a Discord webhook URL"),
  }),
  webhook: z.strictObject({
    webhook: httpUrl("webhook must be an http or https URL"),
    secret: trimmed(
      "webhook needs a secret, the text used to sign each delivery",
    ),
  }),
  pagerduty: z.strictObject({
    pagerduty: trimmed("pagerduty must be an Events API v2 integration key"),
  }),
  opsgenie: z.strictObject({
    opsgenie: trimmed("opsgenie must be an API key"),
    region: z.enum(["us", "eu"]).optional(),
  }),
  ntfy: z.strictObject({
    ntfy: httpUrl("ntfy must be the topic's URL, like https://ntfy.sh/mytopic"),
    token: text.optional(),
  }),
  telegram: z.strictObject({
    // An unquoted chat id is read from YAML as a number.
    telegram: z.preprocess(
      (v) => (typeof v === "number" ? String(v) : v),
      z
        .string()
        .trim()
        .regex(
          /^(-?\d{1,20}|@[A-Za-z][A-Za-z0-9_]{4,31})$/,
          "telegram must be a chat id, like -1001234567890, or a public channel's @name",
        ),
    ),
    token: trimmed("telegram needs token: <bot token>").regex(
      /^\d+:[A-Za-z0-9_-]{20,}$/,
      "telegram's token is not a bot token, which looks like 123456789:AAH4..., as @BotFather gives it",
    ),
  }),
  pushover: z.strictObject({
    pushover: trimmed("pushover must be a user key or a group key").regex(
      PUSHOVER_KEY,
      "pushover must be your user key or a group key, 30 letters and digits",
    ),
    token: trimmed("pushover needs token: <app token>").regex(
      PUSHOVER_KEY,
      "pushover's token is not an application token, which is 30 letters and digits",
    ),
    emergency: z.boolean().optional(),
  }),
  teams: z.strictObject({
    teams: trimmed("teams must be the URL of a Teams workflow").refine(
      isTeamsWebhook,
      'teams must be the URL of a Teams workflow made with "Post to a channel when a webhook request is received", on logic.azure.com or powerplatform.com',
    ),
  }),
};

/** A Teams workflow's address, or an older Office 365 connector's. */
function isTeamsWebhook(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.username || url.password) return false;
  const host = url.hostname.toLowerCase();
  if (host.endsWith(".logic.azure.com") || host.endsWith(".powerplatform.com"))
    return /\/workflows\//i.test(url.pathname);
  return (
    host.endsWith(".webhook.office.com") && /^\/webhookb2\//i.test(url.pathname)
  );
}

const destinationSchema = z.unknown().transform((value, ctx): Destination => {
  const kind = isObject(value)
    ? Object.keys(DESTINATIONS).find((k) => k in value)
    : undefined;
  if (kind === undefined) {
    ctx.addIssue({ code: "custom", message: DESTINATION_HELP });
    return z.NEVER;
  }
  const read = DESTINATIONS[kind].safeParse(value);
  if (read.success) return read.data;
  for (const issue of read.error.issues)
    ctx.addIssue({
      code: "custom",
      message:
        issue.code === "unrecognized_keys"
          ? `${kind} does not take ${issue.keys.join(" or ")}`
          : issue.message,
    });
  return z.NEVER;
});

const smtpShape = z.object({
  host: text,
  port: z.number().int().min(1).max(65535),
  user: text,
  from: text,
  /** A shorthand for one email destination in `alerts.to`. */
  to: text.optional(),
});

const siteAlertsShape = z.object({
  to: z.array(destinationSchema).optional(),
  repeatMinutes: z.number().int().min(0).optional(),
  updates: z.boolean().optional(),
  vendors: z.boolean().optional(),
});

const alertsShape = siteAlertsShape.extend({ smtp: smtpShape.optional() });

// ---------------------------------------------------------------------------
// Maintenance

const maintenanceShape = z.object({
  title: text,
  start: timestamp,
  end: timestamp,
  monitors: z.array(text).min(1).optional(),
  notes: z.string().optional(),
  repeat: z
    .enum(CADENCES, { error: "must be weekly, monthly or monthly-weekday" })
    .optional(),
  /** The last day a repeat may start on, in the page's zone. */
  until: day.optional(),
});

const maintenanceSchema = z.preprocess(
  monitorsFromCheckpoints,
  maintenanceShape.superRefine((w, ctx) => {
    const fail = (path: string, message: string) =>
      ctx.addIssue({ code: "custom", path: [path], message });
    if (w.end <= w.start) fail("end", "end must be after start");
    if (w.until !== undefined && w.repeat === undefined)
      fail("until", "until is for a window that repeats; add repeat");
    if (w.repeat !== undefined && w.end - w.start >= longestWindow(w.repeat))
      fail(
        "end",
        w.repeat === "weekly"
          ? "a window that repeats every week has to be shorter than a week"
          : "a window that repeats every month has to be shorter than four weeks",
      );
  }),
);

// ---------------------------------------------------------------------------
// Pages

const pageShape = z.object({
  name: text,
  /** The hostname that serves it. */
  host: text.optional(),
  /** Its address on the server's own host: /s/<slug>. */
  slug: z
    .string()
    .regex(
      /^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$/,
      "must be 3 to 40 lowercase letters, digits and hyphens",
    )
    .optional(),
  url: z.url().optional(),
  description: text.max(400).optional(),
  logo: text.optional(),
  favicon: text.optional(),
  accent: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/, "must be a colour like #7a3cff")
    .transform((c) => c.toLowerCase())
    .optional(),
  theme: z.enum(["auto", "light", "dark"]).optional(),
  supportUrl: z
    .string()
    .regex(/^(https?:\/\/|mailto:)\S+$/, "must be an http(s) or mailto address")
    .optional(),
  timezone: z
    .string()
    .refine(isTimezone, "is not a time zone, like Europe/Copenhagen")
    .optional(),
  noindex: z.boolean().optional(),
  defaultRange: z.enum(["24h", "7d", "30d", "90d", "1y"]).optional(),
  showDeploys: z.boolean().optional(),
  showLocations: z.boolean().optional(),
  foldGroups: z.boolean().optional(),
  overview: z.boolean().optional(),
  vendorsCount: z.boolean().optional(),
  poweredBy: z.boolean().optional(),
  customCss: z.string().transform(taken(readCustomCss)).optional(),
  footerLinks: z
    .array(z.object({ label: z.string(), url: z.string() }))
    .transform(taken(readFooterLinks))
    .optional(),
  password: text.optional(),
  embedKey: secretKey.optional(),
  uptimeTarget: z.number().min(50).lt(100).optional(),
  /** What the page's subscribers hear. */
  subscribers: z
    .object({
      /** Minutes an outage lasts before they are told; false is never. */
      outageMinutes: z
        .union([z.literal(false), z.number().int().min(0).max(1440)])
        .optional(),
    })
    .optional(),
  monitors: z.array(monitorSchema).default([]),
  components: z.array(componentSchema).default([]),
  /** false turns alerts off for this page. */
  alerts: z.union([z.literal(false), siteAlertsShape]).optional(),
  maintenance: z.array(maintenanceSchema).default([]),
});

const pageSchema = z.preprocess(
  monitorsFromCheckpoints,
  pageShape.superRefine((page, ctx) => {
    const names = [...page.monitors, ...page.components].map((m) => m.name);
    for (const name of twice(names))
      ctx.addIssue({
        code: "custom",
        path: ["monitors"],
        message: `monitor name "${name}" is used more than once`,
      });
    // A window is known by its start, to the minute, and its title.
    const windows = page.maintenance.map(
      (w) => `${Math.floor(w.start / 60_000)}\0${w.title}`,
    );
    if (twice(windows).length > 0)
      ctx.addIssue({
        code: "custom",
        path: ["maintenance"],
        message:
          "two maintenance windows have the same title and start in the same minute",
      });
    page.maintenance.forEach((w, i) => {
      for (const name of w.monitors ?? [])
        if (!names.includes(name))
          ctx.addIssue({
            code: "custom",
            path: ["maintenance", i, "monitors"],
            message: `"${name}" is not a monitor or component of this page`,
          });
    });
  }),
);

/** The values that are there more than once. */
function twice(values: string[]): string[] {
  return [...new Set(values.filter((v, i) => values.indexOf(v) !== i))];
}

// ---------------------------------------------------------------------------
// The file

const adminShape = z.object({
  email: z.email("must be an email address").transform((e) => e.toLowerCase()),
  name: text.optional(),
  password: z.string().min(10, "must be at least 10 characters").optional(),
  /** What `pnpm admin hash-password` prints, for a file without the password. */
  passwordHash: z
    .string()
    .regex(
      /^[0-9a-f]+:[0-9a-f]+$/,
      "is not a hash made by pnpm admin hash-password",
    )
    .optional(),
});

const placeSchema = z.union([
  text.transform((label) => ({ label, region: undefined })),
  z.object({ label: text.optional(), region: text.optional() }),
]);

const fileShape = z.object({
  /** Read by settings.ts, checked here. */
  settings: z.record(z.string(), z.unknown()).optional(),
  checkIntervalSeconds: z.number().int().min(10).optional(),
  retentionDays: z.number().int().min(1).max(3650).optional(),
  admin: adminShape.optional(),
  /** What the check locations are called, by prober name; `home` is this server. */
  probers: z.record(text, placeSchema).default({}),
  alerts: alertsShape.optional(),
  sites: z.array(pageSchema).default([]),
  pages: z.array(pageSchema).default([]),
});

export type FilePage = z.output<typeof pageShape>;
export type FileMonitor = z.output<typeof monitorShape>;
export type FileComponent = z.output<typeof componentShape>;
export type FileMaintenance = z.output<typeof maintenanceShape>;
export type FileAdmin = z.output<typeof adminShape>;

export interface FileConfig extends Omit<
  z.output<typeof fileShape>,
  "sites" | "pages"
> {
  /** `sites` and `pages`, which say the same. */
  pages: FilePage[];
  /** Whether it is written as before the dashboard, with `sites`. */
  old: boolean;
}

/** The host as requests carry it: lowercase and without a port. */
export function bareHost(host: string): string {
  return host.split(":")[0].toLowerCase();
}

/** A problem in every value zod refused, each with its line. */
export function describeIssues(source: Source, error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const at = source.at(issue.path);
      return `${at}: ${issue.message}`;
    })
    .join("\n");
}

type Shape = { shape: Record<string, unknown> };

/** The keys of one part of the file that nothing reads. */
export function unknownKeys(
  source: Source,
  value: unknown,
  { shape }: Shape,
  path: PropertyKey[],
  also: string[] = [],
): string[] {
  if (!isObject(value)) return [];
  return Object.keys(value)
    .filter((key) => !(key in shape) && !also.includes(key))
    .map((key) => `${source.at([...path, key])} is not a key StatOSS knows`);
}

/** Walks the file for keys nothing reads: a typing mistake would else be silent. */
function strayKeys(source: Source): string[] {
  const file = source.value as Record<string, unknown>;
  const out = unknownKeys(source, file, fileShape, []);
  const alerts = (value: unknown, shape: Shape, path: PropertyKey[]) => {
    out.push(...unknownKeys(source, value, shape, path));
  };
  alerts(file.alerts, alertsShape, ["alerts"]);
  if (isObject(file.alerts))
    alerts(file.alerts.smtp, smtpShape, ["alerts", "smtp"]);
  out.push(...unknownKeys(source, file.admin, adminShape, ["admin"]));
  for (const list of ["sites", "pages"]) {
    if (!Array.isArray(file[list])) continue;
    file[list].forEach((page: unknown, i) => {
      if (!isObject(page)) return;
      const at = [list, i];
      const old = ["checkpoints"];
      out.push(...unknownKeys(source, page, pageShape, at, old));
      alerts(page.alerts, siteAlertsShape, [...at, "alerts"]);
      for (const [key, shape] of [
        ["monitors", monitorShape],
        ["checkpoints", monitorShape],
        ["components", componentShape],
        ["maintenance", maintenanceShape],
      ] as const) {
        const items = page[key];
        if (!Array.isArray(items)) continue;
        items.forEach((item, j) =>
          out.push(...unknownKeys(source, item, shape, [...at, key, j], old)),
        );
      }
    });
  }
  return out;
}

/** What is wrong with `settings:`, by name. A bad value leaves that setting as it was. */
function settingProblems(source: Source, settings: unknown): string[] {
  if (!isObject(settings)) return [];
  return Object.entries(settings).flatMap(([key, value]) => {
    const at = source.at(["settings", key]);
    if (!isSettingKey(key)) return [`${at} is not a setting`];
    const read = readSetting(key, value);
    return "error" in read ? [`${at}: ${read.error}`] : [];
  });
}

/**
 * The file as the rest of the app uses it, and what to tell its writer.
 * Throws a ConfigError that lists every mistake with its line.
 */
export function checkConfig(source: Source): {
  config: FileConfig;
  warnings: string[];
} {
  if (!isObject(source.value))
    throw new ConfigError(`${source.name} is empty or is not a list of keys`);
  const read = fileShape.safeParse(source.value);
  if (!read.success) throw new ConfigError(describeIssues(source, read.error));
  const { sites, pages, ...rest } = read.data;
  const config = {
    ...rest,
    pages: [...sites, ...pages],
    old: sites.length > 0,
  };
  const warnings = [
    ...strayKeys(source),
    ...settingProblems(source, rest.settings),
  ];
  const problems: string[] = [];
  const once = (values: string[], what: (value: string) => string) => {
    for (const value of twice(values)) problems.push(what(value));
  };
  once(
    config.pages.flatMap((p) => (p.host ? [bareHost(p.host)] : [])),
    (host) => `host "${host}" is used by more than one page`,
  );
  once(
    config.pages.flatMap((p) => (p.slug ? [p.slug] : [])),
    (slug) => `slug "${slug}" is used by more than one page`,
  );
  once(
    config.pages.flatMap((p) => (p.host || p.slug ? [] : [p.name])),
    (name) => `two pages are named "${name}"; give each a slug or a host`,
  );
  const tokens = config.pages.flatMap((p) =>
    p.monitors.flatMap((m) => (m.token ? [m.token] : [])),
  );
  // The token itself is a secret, so it is not named.
  if (twice(tokens).length > 0)
    problems.push("a heartbeat token is used by more than one monitor");
  if (problems.length > 0)
    throw new ConfigError(
      problems.map((p) => `${source.name}: ${p}`).join("\n"),
    );
  return { config, warnings };
}

/** Where a page's alerts go: its own list, else the file's, with `smtp.to`. */
export function pageDestinationsIn(
  config: Pick<FileConfig, "alerts">,
  page: Pick<FilePage, "alerts">,
): Destination[] {
  if (page.alerts === false) return [];
  if (page.alerts?.to) return page.alerts.to;
  const list = [...(config.alerts?.to ?? [])];
  const to = config.alerts?.smtp?.to;
  if (to && !list.some((d) => "email" in d && d.email === to))
    list.push({ email: to });
  return list;
}
