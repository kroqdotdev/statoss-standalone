export interface DocsSection {
  href: string;
  label: string;
}

/** A piece of a step: plain text, or a link. */
export type DocsPart = string | { href: string; label: string };

/** Three short steps to a first result with one part of the product. */
export interface DocsStart {
  title: string;
  steps: DocsPart[][];
}

export interface DocsGroup {
  title: string;
  sections: DocsSection[];
  /** Shown on the docs home. */
  start?: DocsStart;
}

/** The docs, in groups, in sidebar order. Plain data, shared by server and client. */
export const DOCS_GROUPS: DocsGroup[] = [
  {
    title: "Start",
    sections: [
      { href: "/docs", label: "Overview" },
      { href: "/docs/import", label: "Importing" },
      { href: "/docs/teams", label: "Teams" },
    ],
  },
  {
    title: "Running StatOSS",
    sections: [
      { href: "/docs/settings", label: "Configuration" },
      { href: "/docs/probers", label: "Probers" },
      { href: "/docs/clickhouse", label: "ClickHouse" },
      { href: "/docs/backup", label: "Backup and upgrade" },
    ],
    start: {
      title: "This server",
      steps: [
        [
          "Set its address and mail in the ",
          { href: "/docs/settings", label: "environment" },
          ", and the rest under Server settings in the dashboard.",
        ],
        [
          "Add ",
          { href: "/docs/probers", label: "probers" },
          " in other places, so checks come from more than one network.",
        ],
        [
          "Turn on errors and logs with ",
          { href: "/docs/clickhouse", label: "ClickHouse" },
          ", and set up ",
          { href: "/docs/backup", label: "backups" },
          ".",
        ],
      ],
    },
  },
  {
    title: "Status pages",
    sections: [
      { href: "/docs/page", label: "The status page" },
      { href: "/docs/incidents", label: "Incidents and maintenance" },
      { href: "/docs/subscribers", label: "Subscribers" },
      { href: "/docs/feeds", label: "Feeds and embeds" },
      { href: "/docs/domains", label: "Addresses and domains" },
    ],
    start: {
      title: "A status page",
      steps: [
        [
          'Open the dashboard and name the page. The name goes in the headline, as in "Northwind is up."',
        ],
        [
          "Add each thing to check, or ",
          { href: "/docs/import", label: "import" },
          " what another service has. A URL is the default; ",
          { href: "/docs/checks", label: "the other types" },
          " are in the type picker.",
        ],
        [
          "Choose where ",
          { href: "/docs/alerts", label: "alerts" },
          " go, then share the address. The page is public from the start and the first check runs within a minute.",
        ],
      ],
    },
  },
  {
    title: "Monitoring",
    sections: [
      { href: "/docs/checks", label: "Checks" },
      { href: "/docs/alerts", label: "Alerts" },
      { href: "/docs/deploys", label: "Deploy markers" },
    ],
  },
  {
    title: "On-call",
    sections: [{ href: "/docs/on-call", label: "On-call" }],
    start: {
      title: "On-call alerts",
      steps: [
        [
          "Add a source under a page's Alerts, ",
          { href: "/docs/on-call#sources", label: "Sources" },
          ", and point PagerDuty, Opsgenie or Sentry senders at it.",
        ],
        [
          "Choose where alerts go and when they ",
          { href: "/docs/on-call#acknowledging", label: "repeat" },
          " until someone acknowledges.",
        ],
        [
          "Add ",
          { href: "/docs/on-call#escalation", label: "escalation policies" },
          " and ",
          { href: "/docs/on-call#schedules", label: "schedules" },
          ".",
        ],
      ],
    },
  },
  {
    title: "Errors",
    sections: [
      { href: "/docs/errors", label: "Errors" },
      { href: "/docs/send-errors", label: "Send errors" },
    ],
    start: {
      title: "Errors from an app",
      steps: [
        [
          "Make an app under Apps and copy its ",
          { href: "/docs/send-errors#dsn", label: "DSN" },
          ".",
        ],
        [
          "Put the DSN in any Sentry SDK, in @statoss/sdk or in the Python statoss package, as ",
          { href: "/docs/send-errors", label: "Send errors" },
          " shows.",
        ],
        [
          "Read the ",
          { href: "/docs/errors#issues", label: "issues" },
          " and set ",
          { href: "/docs/errors#alerts", label: "alert rules" },
          ".",
        ],
      ],
    },
  },
  {
    title: "Logs",
    sections: [
      { href: "/docs/logs", label: "Logs" },
      { href: "/docs/send-logs", label: "Send logs" },
    ],
    start: {
      title: "Logs from an app",
      steps: [
        [
          "Make an app under Apps and copy its ",
          { href: "/docs/send-logs#key", label: "key" },
          ".",
        ],
        [
          "Send lines from an SDK, OpenTelemetry, a drain or plain JSON, as ",
          { href: "/docs/send-logs", label: "Send logs" },
          " shows.",
        ],
        [
          { href: "/docs/logs#search", label: "Search" },
          " them, follow them live, and set ",
          { href: "/docs/logs#alerts", label: "log alerts" },
          ".",
        ],
      ],
    },
  },
  {
    title: "API and reference",
    sections: [
      { href: "/docs/api", label: "API" },
      { href: "/docs/agents", label: "MCP" },
      { href: "/docs/search", label: "Search language" },
    ],
  },
];

/** Whether a page is the one at this path: the overview only on its own address. */
export function isCurrent(href: string, pathname: string): boolean {
  return href === "/docs"
    ? pathname === "/docs"
    : pathname === href || pathname.startsWith(`${href}/`);
}

/** The pages in nav order: what the Next link at the foot of a page follows. */
export const DOCS_SECTIONS: DocsSection[] = DOCS_GROUPS.flatMap(
  (group) => group.sections,
);

/** One line per section, for the docs index, the Next link and llms.txt. */
export const DOCS_BLURBS: Record<string, string> = {
  "/docs/search":
    "One search language in Issues, Explore and Logs: words, regular expressions, fields, wildcards, lists, comparisons and Sentry's terms.",
  "/docs/logs":
    "Searching log lines, live tail, patterns, saved views, log alerts, limits and the daily cap.",
  "/docs/send-logs":
    "The SDKs, OpenTelemetry, the Collector, Vercel, Fly, Cloudflare Workers, Heroku and plain JSON.",
  "/docs/checks":
    "HTTP, TCP, DNS, ping, certificate, domain expiry, heartbeat and components. The second opinion, the slow state, groups.",
  "/docs/page":
    "Reading the strips, the headline and the error budget. Logo, colours, your own CSS and footer links, time zone, and the password.",
  "/docs/incidents":
    "Opening, updating and resolving. Maintenance windows, templates, and what subscribers hear.",
  "/docs/alerts":
    "Email, Slack, Discord, Microsoft Teams, Telegram, PagerDuty, Opsgenie, Pushover, ntfy and your own webhook, with its signature.",
  "/docs/subscribers":
    "The subscribe box, per-monitor subscriptions, webhook subscribers and the signed payload.",
  "/docs/feeds":
    "status.json, the badge, RSS and Atom, the widget, llms.txt. Embedding a locked page.",
  "/docs/domains":
    "The page's addresses, a subdomain for every page, your own domain with Caddy.",
  "/docs/deploys": "Marking releases on the response-time chart from CI.",
  "/docs/on-call":
    "Sources for PagerDuty, Opsgenie and Sentry senders, issue alerts, repeats until acknowledged, escalation, schedules, the import.",
  "/docs/errors":
    "Issues and grouping, alert rules, releases and source maps, an app's own levels, categories and fields, limits.",
  "/docs/send-errors":
    "The DSN, @statoss/sdk, the Python statoss package, any Sentry SDK, and moving from Sentry.",
  "/docs/api":
    "Keys and scopes, every endpoint with its fields and examples, errors and limits.",
  "/docs/agents":
    "The MCP endpoint next to every page, the keyed ones over the team, signing in with OAuth, Connected apps.",
  "/docs/import":
    "Moving in from UptimeRobot, Better Stack, Statuspage or a CSV, and subscribers from a CSV.",
  "/docs/teams":
    "Inviting people, roles, working in several teams, who may sign up.",
  "/docs/settings":
    "The environment, config.yaml and Server settings: every setting, its default and where its value comes from.",
  "/docs/probers":
    "Checking from other places: a prober in Docker, on Fly.io or on any box, regions, and the second look.",
  "/docs/clickhouse":
    "Errors and logs are kept in ClickHouse: running it beside StatOSS and connecting the two.",
  "/docs/backup":
    "What to back up, copying the database while it runs, restoring, and moving to a new version.",
};
