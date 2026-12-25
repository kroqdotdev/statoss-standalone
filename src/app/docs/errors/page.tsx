import type { Metadata } from "next";
import Link from "next/link";
import { Doc } from "@/components/docs/Doc";
import { ISSUE_THROTTLES } from "@/db/schema";
import { RULES_MAX, SCHEMA_CAPS } from "@/lib/app-schema";
import {
  ERRORS_APP_RATE_PER_MINUTE,
  ERRORS_RATE_PER_MINUTE,
} from "@/lib/errors-sync";
import {
  DEFAULT_RULE_NAME,
  ESCALATION_FACTOR,
  ESCALATION_FLOOR,
  EVENT_MINUTES,
  MAX_RULES,
  THROTTLE_NAMES,
} from "@/lib/issue-alerts";
import { docsBase } from "@/components/docs/base";
import { setting } from "@/lib/settings";
import {
  BUNDLE_MAX,
  TEAM_BYTES_PER_DAY,
  TEAM_SOURCE_FILES_MAX,
} from "@/lib/sentry-api";

export const metadata: Metadata = {
  title: "Errors: issues, alert rules, releases",
  description:
    "Errors in StatOSS: how events group into issues, alert rules, releases and source maps, an app's own levels, categories and fields, limits, API and MCP.",
  alternates: { canonical: "/docs/errors" },
};

/** How grouping picks an issue. */
const GROUPING: string[] = [
  "The SDK's fingerprint, when it sends one; {{ default }} in it stands for the rest of this list.",
  "The exceptions' types and their in-app frames, each as file or module and function, without line numbers.",
  "With no in-app frames, every frame that names a function.",
  "With no frames, the exception's type and value.",
  "A message: its template when the SDK sends one, else its text.",
];

const SENTRY_CLI = `sentry-cli sourcemaps inject ./dist
sentry-cli sourcemaps upload ./dist
sentry-cli releases new web@1.4.0
sentry-cli releases finalize web@1.4.0`;

const STATOSS_CLI = `npx @statoss/cli sourcemaps upload ./dist --app web --release web@1.4.0
npx @statoss/cli releases new web@1.4.0 --app web
npx @statoss/cli releases deploy web@1.4.0 --app web --env production`;

const SCHEMA = `import { defineSchema, init } from "@statoss/sdk";

const schema = defineSchema({
  levels: { "payment-failed": { like: "error", label: "Payment failed" } },
  categories: { billing: { label: "Billing" } },
  fields: { route: { label: "Route", filterable: true } },
});

const statoss = init({ dsn: process.env.STATOSS_DSN, schema });
statoss.captureException(err, {
  level: "payment-failed",
  category: "billing",
  fields: { route: "/pay" },
});`;

const SENTRY_TAGS = `Sentry.captureException(err, {
  tags: { "statoss.level": "payment-failed", "statoss.category": "billing" },
});`;

function mib(bytes: number): string {
  return bytes >= 1024 ** 3
    ? `${bytes / 1024 ** 3} GB`
    : `${bytes / 1024 ** 2} MB`;
}

/** "1, 5, 15, 60 or 1,440". */
function orList(items: string[]): string {
  return items.length <= 1
    ? items.join("")
    : `${items.slice(0, -1).join(", ")} or ${items.at(-1)}`;
}

export default function ErrorsDoc() {
  const base = docsBase();
  const throttles = ISSUE_THROTTLES.map((t) => THROTTLE_NAMES[t].toLowerCase());
  return (
    <Doc
      title="Errors"
      lede="Errors and messages from your apps, grouped into issues, with alert rules, releases and source maps."
      toc={[
        { id: "what", label: "What it is" },
        { id: "issues", label: "Issues" },
        { id: "grouping", label: "Grouping" },
        { id: "alerts", label: "Alert rules" },
        { id: "releases", label: "Releases" },
        { id: "source-maps", label: "Source maps" },
        { id: "schema", label: "Levels, categories and fields" },
        { id: "limits", label: "Limits" },
        { id: "api", label: "API and MCP" },
      ]}
    >
      <section>
        <h2 id="what">What it is</h2>
        <p>
          An app is one program that sends errors, made in a project with its
          own keys. Events come from any Sentry SDK, @statoss/sdk or the Python
          statoss package;{" "}
          <Link href="/docs/send-errors" className="link">
            Send errors
          </Link>{" "}
          has each way in. An event is an error, thrown or caught, or a message.
        </p>
        <p>
          Issues lists the events grouped, its Events tab searches single
          events, Releases lists what each release brought, and Dashboards holds
          the team&apos;s own charts. Passwords, tokens, cookies, keys and card
          numbers are stored as <code>[Filtered]</code>. A user&apos;s IP
          address is kept only when the event or a browser SDK sends one.
          Transactions, spans, sessions, replays, profiles and attachments are
          taken and not stored.
        </p>
      </section>

      <section>
        <h2 id="issues">Issues</h2>
        <p>
          An issue is the events that group together, numbered per app as{" "}
          <code>WEB-12</code>. Its page has the latest event with its stack,
          breadcrumbs and tags, and why its events grouped.
        </p>
        <ul>
          <li>
            The tabs are Unresolved, For review (new or regressed in the last 7
            days and not yet reviewed), Regressed, Archived and Resolved.
          </li>
          <li>
            An issue can be resolved, resolved in the next release, archived
            until a date or for good, assigned, commented on, and merged with
            others.
          </li>
          <li>An event after an issue was resolved reopens it as regressed.</li>
          <li>
            Priority follows the level until someone sets it: error and fatal
            are high, warning medium, the rest low.
          </li>
          <li>
            Open in agent types a prompt to fix the issue into T3 Code, Claude
            Code, Codex or Cursor, without sending it. The prompt names the
            issue, the event shown and the MCP tools that read the rest. Copy
            prompt is for any other agent. With the app&apos;s Repository set
            (GitHub owner/name, in its settings), T3 Code, Claude Code and Codex
            open that project.
          </li>
        </ul>
      </section>

      <section>
        <h2 id="grouping">Grouping</h2>
        <p>The first of these that applies decides an event&apos;s issue:</p>
        <ol>
          {GROUPING.map((rule) => (
            <li key={rule}>{rule}</li>
          ))}
        </ol>
        <p>
          File names lose their query and hashes (<code>main.8f3a2b1c.js</code>{" "}
          reads <code>main.js</code>), and numbers, ids, email addresses and
          URLs are taken out of values. Source maps are applied first, so the
          same error from two builds lands in one issue.
        </p>
      </section>

      <section>
        <h2 id="alerts">Alert rules</h2>
        <p>
          An app&apos;s alert rules open{" "}
          <Link href="/docs/on-call" className="link">
            on-call
          </Link>{" "}
          alerts, routed, repeated and escalated as any source&apos;s are. A
          rule opens them on a status page, or on its project&apos;s on-call
          when the project has no status page. An app holds up to {MAX_RULES}{" "}
          rules. A rule has:
        </p>
        <ul>
          <li>
            When: a new issue, a regression, an escalation (an hour with at
            least {ESCALATION_FLOOR} events and {ESCALATION_FACTOR} times the
            issue&apos;s hourly average over the week before), or N events in{" "}
            {orList(EVENT_MINUTES.map((m) => m.toLocaleString("en")))} minutes.
          </li>
          <li>
            If: the issue&apos;s priority, the event&apos;s level, environment,
            release, tags, and the issue&apos;s category.
          </li>
          <li>
            How often, per issue: {orList(throttles)}. A regression alerts once
            whatever the release.
          </li>
          <li>
            Then: the page&apos;s destinations or its own, an escalation policy,
            or nobody paged.
          </li>
        </ul>
        <p>
          Each app starts with one rule, {DEFAULT_RULE_NAME}: new and regressed
          high-priority issues, once per release, to the page&apos;s
          destinations. It is made with the app when the team has on-call and
          the app shows on a status page (or its project already has on-call of
          its own), else with the app&apos;s first new issue; removed, it is not
          made again. Resolving an issue&apos;s alert resolves the issue, and
          resolving or archiving the issue resolves its alerts. An issue can
          open an incident, internal by default.
        </p>
      </section>

      <section>
        <h2 id="releases">Releases</h2>
        <p>
          A release exists once an event names it, from the SDK&apos;s{" "}
          <code>release</code> option, or once sentry-cli or the StatOSS CLI
          makes it. Releases, under Issues, lists each with its app, first and
          last seen, events, new issues, regressions, and the{" "}
          <Link href="/docs/deploys" className="link">
            deploy marker
          </Link>{" "}
          of the same version.
        </p>
        <p>
          &quot;Resolve in the next release&quot; keeps an issue open until a
          newer release of its app reports in without its events; it is then
          resolved in that release. Later events from an older release leave it
          closed.
        </p>
      </section>

      <section>
        <h2 id="source-maps">Source maps</h2>
        <p>
          Minified JavaScript frames are mapped back to source before events are
          grouped, by the debug ID written into each file and its map.
          @statoss/sdk and Sentry&apos;s JavaScript SDKs send the debug IDs.
          Upload the maps with a write{" "}
          <Link href="/docs/api#keys-and-scopes" className="link">
            API key
          </Link>
          , from sentry-cli with the settings on{" "}
          <Link href="/docs/send-errors#sentry" className="link">
            Moving from Sentry
          </Link>
          :
        </p>
        <pre>
          <code>{SENTRY_CLI}</code>
        </pre>
        <p>
          Or from the StatOSS CLI, which adds the debug IDs itself and reads the
          key from <code>STATOSS_API_KEY</code>:
        </p>
        <pre>
          <code>{STATOSS_CLI}</code>
        </pre>
        <ul>
          <li>
            A deploy recorded either way is a deploy marker on each page of the
            release&apos;s apps.
          </li>
          <li>
            The app&apos;s page lists its bundles. An event that came before its
            maps stays as it came.
          </li>
          <li>
            A bundle is {mib(BUNDLE_MAX)} at most. A team uploads up to{" "}
            {mib(TEAM_BYTES_PER_DAY)} a day and keeps up to{" "}
            {mib(TEAM_SOURCE_FILES_MAX)} of maps; maps are kept 90 days.
          </li>
        </ul>
      </section>

      <section>
        <h2 id="schema">Levels, categories and fields</h2>
        <p>
          Each app has its own levels, categories and fields, set on its page
          under Levels, categories and fields. An event names them with two
          tags, <code>statoss.level</code> and <code>statoss.category</code>;
          its Sentry level stays the nearest of the five, so other tools read it
          as before. Values not seen before show as seen, and can be kept,
          renamed, recoloured, merged or hidden. A change reaches old events at
          once.
        </p>
        <ul>
          <li>
            A level ranks as fatal, error, warning, info, debug or trace, which
            sets its issues&apos; priority and their alerts&apos; severity.
          </li>
          <li>
            A category has a label, a colour, an order, an owner, and can be
            hidden.
          </li>
          <li>
            A field is a tag key with a label, a type (text or number), a unit,
            and whether it is a filter in Events. Any field can be searched as{" "}
            <code>key:value</code> on Issues and in Events.
          </li>
          <li>
            Rules sort events into a level or a category by a tag, the logger,
            the exception type, the culprit, the title or the message: is,
            starts with, or contains. An event&apos;s own tags win.
          </li>
          <li>
            An app holds up to {SCHEMA_CAPS.level} levels,{" "}
            {SCHEMA_CAPS.category} categories, {SCHEMA_CAPS.field} fields and{" "}
            {RULES_MAX} rules.
          </li>
        </ul>
        <p>
          With @statoss/sdk the schema lives in code, and a wrong name fails to
          compile:
        </p>
        <pre>
          <code>{SCHEMA}</code>
        </pre>
        <p>With a Sentry SDK, set the tags:</p>
        <pre>
          <code>{SENTRY_TAGS}</code>
        </pre>
        <p>
          <code>npx @statoss/cli schema</code> shows what the code&apos;s schema
          would change on the server, and <code>--apply</code> applies it.
        </p>
      </section>

      <section>
        <h2 id="limits">Limits</h2>
        <p>
          On this server a team takes{" "}
          {setting("errorsPerMonth").toLocaleString("en")} errors and messages a
          month, kept {setting("errorRetentionDays")} days. Both are{" "}
          <Link href="/docs/settings#errors-and-logs" className="link">
            settings
          </Link>
          .
        </p>
        <ul>
          <li>
            The month is the calendar month in UTC, counted across the
            team&apos;s apps. Past it, events are refused with 429 until the
            month ends.
          </li>
          <li>
            An app may use half of the team&apos;s month unless its share is set
            from 1% to 100% under its Settings; past it, 429 for that app until
            the month ends, while the team&apos;s other apps go on.
          </li>
          <li>
            A key sends up to {ERRORS_RATE_PER_MINUTE.toLocaleString("en")}{" "}
            events a minute, or less where its rate is set from 10 up; past it,
            429. An app sends up to{" "}
            {ERRORS_APP_RATE_PER_MINUTE.toLocaleString("en")} a minute over all
            its keys. Feedback and cron check-ins have a separate bucket of the
            same size per key and per app.
          </li>
          <li>
            A key can be limited to some websites: a request from another gets
            403. A key in a web page is public, so{" "}
            <Link
              href="/docs/send-errors#protect-a-browser-dsn"
              className="link"
            >
              Send errors
            </Link>{" "}
            has the three settings for it.
          </li>
          <li>
            A request is at most 8 MiB, before and after decompression. An event
            over 1 MiB is dropped.
          </li>
          <li>
            Strings are cut at 8 KiB, a stack keeps 250 frames, and an event its
            last 100 breadcrumbs.
          </li>
        </ul>
      </section>

      <section>
        <h2 id="api">API and MCP</h2>
        <p>
          The{" "}
          <Link href="/docs/api#apps" className="link">
            API
          </Link>{" "}
          has apps and their keys, issues, events, releases, source map bundles,
          alert rules, the schema and dashboards under <code>/api/v1</code>. A
          read key reads; changes need a write key. Merges and removals answer
          with what they would do until the request says{" "}
          <code>&quot;confirm&quot;: true</code>.
        </p>
        <p>
          The keyed{" "}
          <Link href="/docs/agents" className="link">
            MCP
          </Link>{" "}
          has the same as tools, such as <code>list_issues</code>,{" "}
          <code>get_issue</code>, <code>update_issue</code>,{" "}
          <code>update_issues</code>, <code>merge_issues</code>,{" "}
          <code>search_events</code>, <code>get_event</code>,{" "}
          <code>list_releases</code>, <code>list_sourcemaps</code>,{" "}
          <code>create_alert_rule</code> and <code>plan_schema_change</code>.{" "}
          <code>{base}/api/v1/mcp/apps/&lt;app&gt;</code> holds one app&apos;s
          tools, the app by id or slug.
        </p>
        <p>
          From a shell, <code>npx @statoss/cli issues list</code>,{" "}
          <code>issues get WEB-12</code>,{" "}
          <code>issues resolve WEB-12 WEB-15</code> and{" "}
          <code>issues comment WEB-12 &lt;text&gt;</code> do the same; each
          takes <code>--json</code>.
        </p>
      </section>
    </Doc>
  );
}
