import { settingsIn } from "./config-file/source";

/**
 * What can be set about an installation, in one table. A value comes from
 * the first of these that has one: the environment, `settings:` in
 * config.yaml, the dashboard (Settings, Server), the default here. The
 * dashboard shows each one with where its value comes from, and can change
 * those that neither the environment nor the file decides.
 *
 * Secrets are not here: they are read from the environment alone (env.ts).
 */

interface Base {
  /** The environment variable. */
  env: string;
  group: SettingGroup;
  label: string;
  help: string;
}

type Definition =
  | (Base & { type: "int"; default: number; min: number; max: number })
  | (Base & { type: "bool"; default: boolean })
  | (Base & { type: "text"; default: string; max?: number; url?: boolean })
  | (Base & { type: "list"; default: string[] })
  | (Base & { type: "choice"; default: string; choices: readonly string[] });

export const SETTING_GROUPS = [
  "General",
  "Checks",
  "Alerts and incidents",
  "History",
  "Limits",
  "Errors and logs",
] as const;
export type SettingGroup = (typeof SETTING_GROUPS)[number];

export const SETTINGS = {
  appName: {
    type: "text",
    env: "APP_NAME",
    default: "StatOSS",
    max: 40,
    group: "General",
    label: "Name",
    help: "Shown in the dashboard, in emails and as the sender of alerts.",
  },
  address: {
    type: "text",
    url: true,
    env: "APP_URL",
    default: "",
    max: 200,
    group: "General",
    label: "Server address",
    help: "Where people reach this server, such as https://status.example.com. Links in emails and alerts start with it. Unset, it is kept from the first sign-up in a browser, or, when config.yaml or a command made the first account, from its first sign-in in a browser. An admin can change it.",
  },
  homePage: {
    type: "text",
    env: "HOME_PAGE",
    default: "",
    max: 40,
    group: "General",
    label: "Front page",
    help: "The address of the status page shown at the root of this server. Empty shows the only page when there is just one, and the sign-in page otherwise. Set it to dashboard to always open the dashboard.",
  },
  signup: {
    type: "choice",
    env: "SIGNUP",
    default: "invite",
    choices: ["invite", "open"],
    group: "General",
    label: "Sign-up",
    help: "invite: after the first account, only people a team has invited. open: anyone who can reach this server can make an account, with a team of their own.",
  },
  poweredBy: {
    type: "bool",
    env: "POWERED_BY",
    default: true,
    group: "General",
    label: "Credit in the footer",
    help: "Whether status pages may show a link to StatOSS. Each page can turn its own off. Off here removes it from every page.",
  },
  checkIntervalSeconds: {
    type: "int",
    env: "CHECK_INTERVAL_SECONDS",
    default: 60,
    min: 10,
    max: 3600,
    group: "Checks",
    label: "Check interval",
    help: "Seconds between checks. A monitor can have a longer interval of its own. A change takes effect after a restart.",
  },
  checkTimeoutSeconds: {
    type: "int",
    env: "CHECK_TIMEOUT_SECONDS",
    default: 10,
    min: 1,
    max: 15,
    group: "Checks",
    label: "Timeout",
    help: "Seconds a check waits before it counts as failed.",
  },
  downAfter: {
    type: "int",
    env: "DOWN_AFTER",
    default: 2,
    min: 1,
    max: 20,
    group: "Checks",
    label: "Failed checks before down",
    help: "Failed checks in a row before a monitor is down.",
  },
  slowAfter: {
    type: "int",
    env: "SLOW_AFTER",
    default: 2,
    min: 1,
    max: 20,
    group: "Checks",
    label: "Slow checks before slow",
    help: "Checks over the threshold in a row before a monitor is slow.",
  },
  confirmFailures: {
    type: "bool",
    env: "CONFIRM_FAILURES",
    default: true,
    group: "Checks",
    label: "Recheck failures",
    help: "Whether a failed or slow check is run again before it counts, from another prober in the region when there is one.",
  },
  concurrentChecks: {
    type: "int",
    env: "CONCURRENT_CHECKS",
    default: 200,
    min: 1,
    max: 2000,
    group: "Checks",
    label: "Checks at once",
    help: "The most checks that run at the same time. A change takes effect after a restart.",
  },
  userAgent: {
    type: "text",
    env: "CHECK_USER_AGENT",
    default: "",
    max: 200,
    group: "Checks",
    label: "User agent",
    help: "The User-Agent header HTTP checks send. A monitor's own User-Agent header wins. Empty uses the built-in one.",
  },
  canaryUrls: {
    type: "list",
    env: "CANARY_URLS",
    default: [
      "https://www.cloudflare.com/cdn-cgi/trace",
      "https://www.google.com/generate_204",
    ],
    group: "Checks",
    label: "Control addresses",
    help: "A prober alone in its region fetches these after a failure. When none of them answers, the prober's own network is at fault and the failure is not recorded. Empty turns this off, for a network without internet access.",
  },
  autoIncidents: {
    type: "bool",
    env: "AUTO_INCIDENTS",
    default: true,
    group: "Alerts and incidents",
    label: "Automatic incidents",
    help: "Whether a monitor that goes down opens an incident on its page.",
  },
  incidentReopenMinutes: {
    type: "int",
    env: "INCIDENT_REOPEN_MINUTES",
    default: 30,
    min: 0,
    max: 1440,
    group: "Alerts and incidents",
    label: "Reopen window",
    help: "Minutes after an automatic incident closes in which a new outage reopens it instead of starting another.",
  },
  incidentSettleMinutes: {
    type: "int",
    env: "INCIDENT_SETTLE_MINUTES",
    default: 10,
    min: 0,
    max: 240,
    group: "Alerts and incidents",
    label: "Settle time",
    help: "Minutes a reopened incident's monitors must stay up before it closes again.",
  },
  emailRepeatMinutes: {
    type: "int",
    env: "EMAIL_REPEAT_MINUTES",
    default: 30,
    min: 1,
    max: 1440,
    group: "Alerts and incidents",
    label: "Minutes between repeat emails",
    help: "The shortest time between repeated alert emails. Other destinations follow the page's own setting.",
  },
  emailRepeats: {
    type: "int",
    env: "EMAIL_REPEATS",
    default: 24,
    min: 0,
    max: 1000,
    group: "Alerts and incidents",
    label: "Email repeats per outage",
    help: "The most repeated alert emails one outage sends to an address.",
  },
  retentionDays: {
    type: "int",
    env: "RETENTION_DAYS",
    default: 30,
    min: 1,
    max: 3650,
    group: "History",
    label: "Checks kept",
    help: "Days each check result is kept, with its error and timings. The lists of failed checks read them.",
  },
  historyDays: {
    type: "int",
    env: "HISTORY_DAYS",
    default: 400,
    min: 7,
    max: 3650,
    group: "History",
    label: "Totals kept",
    help: "Days the hourly and daily totals are kept. The long views and the uptime figures read them.",
  },
  recordDays: {
    type: "int",
    env: "RECORD_DAYS",
    default: 365,
    min: 30,
    max: 3650,
    group: "History",
    label: "Alerts, deploys and audit log kept",
    help: "Days a closed alert, a deploy marker and a line in the audit log are kept.",
  },
  maxPages: {
    type: "int",
    env: "MAX_PAGES",
    default: 1000,
    min: 1,
    max: 100_000,
    group: "Limits",
    label: "Status pages per team",
    help: "The most status pages one team can have.",
  },
  maxMonitors: {
    type: "int",
    env: "MAX_MONITORS",
    default: 5000,
    min: 1,
    max: 100_000,
    group: "Limits",
    label: "Monitors per team",
    help: "The most monitors one team can have. Any past it are paused.",
  },
  maxMonitorsPerPage: {
    type: "int",
    env: "MAX_MONITORS_PER_PAGE",
    default: 1000,
    min: 1,
    max: 100_000,
    group: "Limits",
    label: "Monitors per page",
    help: "The most monitors one page can have. Any past it are paused.",
  },
  maxTeam: {
    type: "int",
    env: "MAX_TEAM",
    default: 1000,
    min: 1,
    max: 100_000,
    group: "Limits",
    label: "People per team",
    help: "The most people one team can have.",
  },
  maxSubscribers: {
    type: "int",
    env: "MAX_SUBSCRIBERS",
    default: 100_000,
    min: 0,
    max: 10_000_000,
    group: "Limits",
    label: "Subscribers per page",
    help: "The most confirmed subscribers one page can have. 0 turns subscriptions off.",
  },
  maxAlertSources: {
    type: "int",
    env: "MAX_ALERT_SOURCES",
    default: 1000,
    min: 0,
    max: 100_000,
    group: "Limits",
    label: "Alert sources per team",
    help: "The most alert sources (integration keys) one team can have. 0 turns on-call off.",
  },
  errorsPerMonth: {
    type: "int",
    env: "ERRORS_PER_MONTH",
    default: 10_000_000,
    min: 1,
    max: 4_000_000_000,
    group: "Errors and logs",
    label: "Errors per team each month",
    help: "Error events a team can send in a month. Past it, more are refused until the month turns.",
  },
  errorRetentionDays: {
    type: "int",
    env: "ERROR_RETENTION_DAYS",
    default: 90,
    min: 1,
    max: 3650,
    group: "Errors and logs",
    label: "Errors kept",
    help: "Days an error event is kept.",
  },
  logsMaxDailyMegabytes: {
    type: "int",
    env: "LOGS_MAX_DAILY_MB",
    default: 10_240,
    min: 10,
    max: 10_000_000,
    group: "Errors and logs",
    label: "Highest daily log cap",
    help: "The highest daily cap in megabytes a team can set for its logs.",
  },
} as const satisfies Record<string, Definition>;

export type SettingKey = keyof typeof SETTINGS;
type ValueOf<D> = D extends { type: "int" }
  ? number
  : D extends { type: "bool" }
    ? boolean
    : D extends { type: "list" }
      ? string[]
      : string;
export type SettingValue<K extends SettingKey> = ValueOf<(typeof SETTINGS)[K]>;
export type AnyValue = number | boolean | string | string[];

export type SettingOrigin = "environment" | "file" | "dashboard" | "default";

// Kept on globalThis: the scheduler and the routes each load their own copy
// of this module and must agree.
const globals = globalThis as {
  __statossSettings?: Map<string, string>;
  /** The address setting, for env.ts, which forms in the browser import too. */
  __statossAddress?: () => string;
  __statossSettingsFile?: {
    path: string;
    stamp: string;
    values: Record<string, unknown>;
  };
};

/** The dashboard's values, as src/db reads them at start and after a save. */
export function keepStoredValues(rows: Array<{ key: string; value: string }>) {
  globals.__statossSettings = new Map(rows.map((r) => [r.key, r.value]));
}

export function configPath(): string {
  return process.env.CONFIG_PATH || "./config.yaml";
}

globals.__statossAddress = () => setting("address");

/** `settings:` of config.yaml, read again when the file changes. */
function fileValues(): Record<string, unknown> {
  const path = configPath();
  let stamp: string;
  try {
    const s = process.getBuiltinModule("node:fs").statSync(path);
    stamp = `${s.mtimeMs}:${s.size}`;
  } catch {
    return {};
  }
  const held = globals.__statossSettingsFile;
  if (held && held.path === path && held.stamp === stamp) return held.values;
  let values: Record<string, unknown> = {};
  try {
    values = settingsIn(
      process.getBuiltinModule("node:fs").readFileSync(path, "utf8"),
    );
  } catch (err) {
    // config-file/ says what is wrong with the file.
    console.error(
      `[settings] ${path} could not be read: ${err instanceof Error ? err.message : err}`,
    );
    values = held?.values ?? {};
  }
  globals.__statossSettingsFile = { path, stamp, values };
  return values;
}

/** A value as given, in the setting's own type, or why it is not one. */
export function readSetting(
  key: SettingKey,
  given: unknown,
): { value: AnyValue } | { error: string } {
  const def: Definition = SETTINGS[key];
  switch (def.type) {
    case "int": {
      const n = typeof given === "number" ? given : Number(String(given));
      if (
        String(given).trim() === "" ||
        !Number.isInteger(n) ||
        n < def.min ||
        n > def.max
      )
        return {
          error: `${def.label} has to be a whole number from ${def.min} to ${def.max}.`,
        };
      return { value: n };
    }
    case "bool": {
      const text = String(given).trim().toLowerCase();
      if (["1", "true", "yes", "on"].includes(text)) return { value: true };
      if (["0", "false", "no", "off", ""].includes(text))
        return { value: false };
      return { error: `${def.label} has to be true or false.` };
    }
    case "list": {
      const list = Array.isArray(given) ? given : String(given).split(",");
      if (list.some((v) => typeof v !== "string"))
        return { error: `${def.label} has to be a list.` };
      return {
        value: (list as string[]).map((v) => v.trim()).filter(Boolean),
      };
    }
    case "choice": {
      const text = String(given).trim();
      return def.choices.includes(text)
        ? { value: text }
        : { error: `${def.label} has to be ${def.choices.join(" or ")}.` };
    }
    case "text": {
      const text = String(given ?? "").trim();
      if (text.length > (def.max ?? 500))
        return { error: `${def.label} can be ${def.max ?? 500} characters.` };
      if (!def.url || text === "") return { value: text };
      const url = URL.parse(text);
      return url && /^https?:$/.test(url.protocol)
        ? { value: url.origin }
        : {
            error: `${def.label} has to start with http:// or https:// and name a host.`,
          };
    }
  }
}

const warned = new Set<string>();

/** Where a setting's value comes from, and the value. */
export function resolveSetting(key: SettingKey): {
  value: AnyValue;
  origin: SettingOrigin;
} {
  const def: Definition = SETTINGS[key];
  const given: Array<[SettingOrigin, unknown]> = [
    // Compose files pass an unset variable on as an empty one.
    ["environment", process.env[def.env] || undefined],
    ["file", fileValues()[key]],
    ["dashboard", globals.__statossSettings?.get(key)],
  ];
  for (const [origin, raw] of given) {
    if (raw === undefined || raw === null) continue;
    const read = readSetting(key, raw);
    if ("value" in read) return { value: read.value, origin };
    const complaint = `${origin}:${key}:${String(raw)}`;
    if (!warned.has(complaint)) {
      warned.add(complaint);
      console.warn(`[settings] ${read.error} Ignored from the ${origin}.`);
    }
  }
  return { value: def.default as AnyValue, origin: "default" };
}

export function setting<K extends SettingKey>(key: K): SettingValue<K> {
  return resolveSetting(key).value as SettingValue<K>;
}

export function isSettingKey(key: string): key is SettingKey {
  return Object.hasOwn(SETTINGS, key);
}

/** Names under `settings:` that mean nothing, so a typo is not silent. */
export function unknownFileSettings(): string[] {
  return Object.keys(fileValues()).filter((key) => !isSettingKey(key));
}
