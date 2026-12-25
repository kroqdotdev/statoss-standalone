import type { Metadata } from "next";
import Link from "next/link";
import { Doc } from "@/components/docs/Doc";
import { setting } from "@/lib/settings";
import {
  LOGS_DEFAULT_CAP_BYTES,
  LOGS_DEFAULT_RETENTION_DAYS,
  LOGS_RETENTION_CHOICES,
} from "@/lib/logs-settings";

export const metadata: Metadata = {
  title: "Logs: search, live tail, patterns, alerts",
  description:
    "Searching log lines in StatOSS: the search language, live tail, patterns, saved views, log alerts, limits and the daily cap.",
  alternates: { canonical: "/docs/logs" },
};

const ALERTS: Array<[string, string]> = [
  ["match", "at least N lines in W minutes"],
  ["fewer", "fewer than N lines in W minutes"],
  ["absent", "no line in W minutes"],
];

function gib(bytes: number): string {
  return `${(bytes / 1024 ** 3).toLocaleString("en")} GiB`;
}

export default function LogsDoc() {
  const retention = LOGS_RETENTION_CHOICES.filter(
    (d) => d !== LOGS_DEFAULT_RETENTION_DAYS,
  );
  return (
    <Doc
      title="Logs"
      lede="Log lines from your apps, kept beside their errors and searched with one box."
      toc={[
        { id: "what", label: "What it is" },
        { id: "search", label: "Searching" },
        { id: "tail", label: "Live tail" },
        { id: "patterns", label: "Patterns" },
        { id: "views", label: "Saved views" },
        { id: "alerts", label: "Alerts" },
        { id: "limits", label: "Limits and the daily cap" },
        { id: "api", label: "API, MCP and CLI" },
      ]}
    >
      <section>
        <h2 id="what">What it is</h2>
        <p>
          Logs need{" "}
          <Link href="/docs/clickhouse" className="link">
            ClickHouse
          </Link>
          , which keeps the lines. Lines come from the StatOSS and Sentry SDKs,
          OpenTelemetry, the Vercel, Fly, Cloudflare and Heroku drains, and
          plain JSON, each with an app&apos;s key.{" "}
          <Link href="/docs/send-logs" className="link">
            Send logs
          </Link>{" "}
          has each way in.
        </p>
        <p>
          Logs, in the dashboard, shows the lines newest first with their time,
          level, service and body, a chart of their volume by level above them,
          and facets beside them: level, app, service, environment and the
          commonest attributes with their top values. A line opens to its JSON,
          the 25 lines either side of it from the same app and service, and the
          issues of its trace. An issue shows the logs of its latest
          event&apos;s trace, or the app&apos;s lines in the five minutes before
          it.
        </p>
        <p>
          Each line has a time, a level (OpenTelemetry&apos;s severity, 1 to 24,
          or one of the app&apos;s own levels), a body, a service, an
          environment, a release, a trace and span id, and attributes, nested
          ones flattened with dots. Passwords, tokens, cookies, keys and the
          like are stored as <code>[Filtered]</code>.
        </p>
      </section>

      <section>
        <h2 id="search">Searching</h2>
        <p>
          The box takes the search language Issues and Events take:{" "}
          <Link href="/docs/search" className="link">
            Search language
          </Link>{" "}
          has every term. In Logs, words, phrases and <code>/regex/</code> read
          the body; <code>key:value</code> reads an attribute, or the{" "}
          <code>service:</code>, <code>env:</code>, <code>release:</code>,{" "}
          <code>source:</code>, <code>trace:</code> and <code>span:</code>{" "}
          columns; <code>key:/regex/</code> matches an attribute;{" "}
          <code>level:error</code> is OpenTelemetry&apos;s range, and{" "}
          <code>pattern:</code> a pattern by its number.
        </p>
        <p>
          The same search finds the same lines in the dashboard, log alerts, the
          API and the MCP.
        </p>
      </section>

      <section>
        <h2 id="tail">Live tail</h2>
        <p>
          Live tail adds new lines at the top every 2 seconds. It pauses while
          the list is scrolled away from the top or a line is open; &quot;N
          new&quot; goes on. From a terminal:{" "}
          <code>npx @statoss/cli logs tail</code>.
        </p>
      </section>

      <section>
        <h2 id="patterns">Patterns</h2>
        <p>
          A line&apos;s pattern is its body with numbers, hex, UUIDs, IP and
          email addresses and quoted strings written <code>&lt;*&gt;</code>.
          Patterns lists the range&apos;s patterns by count, each with a sample
          line. &quot;Only this&quot; keeps a pattern&apos;s lines, &quot;Hide
          this&quot; leaves them out.
        </p>
      </section>

      <section>
        <h2 id="views">Saved views</h2>
        <p>
          A saved view is a name for a search and its filters, kept for the
          team. Its link opens it: <code>/app/logs?view=&lt;id&gt;</code>.
          Issues and Events have them too.
        </p>
      </section>

      <section>
        <h2 id="alerts">Alerts</h2>
        <p>
          An app&apos;s log alerts sit beside its issue alert rules: a search,
          one condition, and an on-call alert when it holds, routed and paged as
          issue alerts are.
        </p>
        <table>
          <thead>
            <tr>
              <th>Condition</th>
              <th>Holds with</th>
            </tr>
          </thead>
          <tbody>
            {ALERTS.map(([name, holds]) => (
              <tr key={name}>
                <td>
                  <code>{name}</code>
                </td>
                <td>{holds}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p>
          W is 1 to 1,440 minutes. An alert fires once the condition has held
          for C minutes (0 is at once) and resolves once it has been false for R
          minutes, each 0 to 60. Rules are checked once a minute. An alert
          carries up to five sample lines and a link to the search.
        </p>
        <p>
          A fewer or absent rule waits until a check has once found its
          condition false: a line for absent, N lines for fewer. A rule made
          before its app sends anything does not fire on lines that never came,
          and the rule&apos;s page says it is waiting. Editing its search, kind
          or environments starts the wait again; a new N or W does not.
        </p>
      </section>

      <section>
        <h2 id="limits">Limits and the daily cap</h2>
        <ul>
          <li>
            Each team has a daily cap, {gib(LOGS_DEFAULT_CAP_BYTES)} unless an
            owner or admin sets another under Settings, Logs, up to{" "}
            {(setting("logsMaxDailyMegabytes") / 1024).toLocaleString("en")} GiB
            on this server. A line&apos;s size is its body plus its attribute
            keys and values. At the cap, lines are refused with 429 until
            midnight UTC, and Logs says so.
          </li>
          <li>
            Lines are kept {LOGS_DEFAULT_RETENTION_DAYS} days, or{" "}
            {retention.slice(0, -1).join(", ")} or {retention.at(-1)} as
            Settings, Logs says.
          </li>
          <li>An app sends up to 60,000 lines a minute; past it, 429.</li>
          <li>
            A request is at most 8 MiB, before and after decompression; past it,
            413. Lines past its first 5,000 are rejected.
          </li>
          <li>
            A body is cut at 64 KiB, with its size in bytes as{" "}
            <code>statoss.truncated</code>. A line keeps 128 attributes, keys up
            to 128 characters, values up to 8 KiB.
          </li>
        </ul>
        <p>
          A 429 or 503 carries Retry-After; the SDKs and the Collector wait and
          send again.
        </p>
      </section>

      <section>
        <h2 id="api">API, MCP and CLI</h2>
        <p>
          <code>GET /api/v1/logs</code> searches with <code>q</code>,{" "}
          <code>apps</code>, <code>environment</code>, and <code>range</code> or{" "}
          <code>from</code> and <code>to</code>, newest first, a page at a time.{" "}
          <code>GET /api/v1/logs/&#123;id&#125;</code> gives a line with the
          lines around it, and <code>/api/v1/logs/volume</code>,{" "}
          <code>/facets</code> and <code>/patterns</code> the rest of the
          screen. Saved views are under <code>/api/v1/views</code>, log alerts
          under <code>/api/v1/apps/&#123;app&#125;/log-alerts</code>. A read key
          does for reading.
        </p>
        <p>
          The MCP has <code>search_logs</code>, <code>tail_logs</code>,{" "}
          <code>get_log</code>, <code>log_volume</code>, <code>log_facets</code>
          , <code>log_patterns</code>, the views and the log alerts.
        </p>
        <pre>
          <code>{`npx @statoss/cli logs tail 'level:>=warn service:api'
npx @statoss/cli logs search '"timed out"' --since 1h --limit 50`}</code>
        </pre>
        <p>
          The CLI reads <code>STATOSS_URL</code>, this server&apos;s address,
          and <code>STATOSS_API_KEY</code>; tail polls every 2 seconds until
          Ctrl-C, and search reaches back 31 days at most.
        </p>
      </section>
    </Doc>
  );
}
