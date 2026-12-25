import type { Metadata } from "next";
import Link from "next/link";
import { Doc } from "@/components/docs/Doc";
import { LogRecipes } from "@/components/docs/LogRecipes";
import { ingestHost } from "@/lib/apps";
import { logRecipes, placeholderValues } from "@/lib/log-recipes";

export const metadata: Metadata = {
  title: "Send logs: SDKs, OpenTelemetry, Vercel, Heroku",
  description:
    "Sending log lines to StatOSS from the SDKs, OpenTelemetry, the Collector, Vercel, Fly, Cloudflare Workers, Heroku and plain JSON.",
  alternates: { canonical: "/docs/send-logs" },
};

/** What a JSON line's fields become. */
const FIELDS: Array<[string, string]> = [
  [
    "Time",
    "timestamp, time, ts, @timestamp or date: seconds, milliseconds, nanoseconds or ISO; else when it arrived",
  ],
  [
    "Level",
    "level, severity, log.level, lvl or levelname: a word such as warn or error, a pino or syslog number; else info",
  ],
  [
    "Body",
    "message, msg, body, log or text; one that is not a string is kept as JSON",
  ],
  ["Service", "service.name or service"],
  [
    "Environment",
    "deployment.environment.name, deployment.environment, environment or env",
  ],
  ["Release", "service.version or release"],
  ["Trace", "traceId, trace.id or trace_id, and the span's likewise"],
  ["Attributes", "everything else, nested fields flattened with dots"],
];

const ANSWERS: Array<[string, string]> = [
  [
    "200",
    'Read. /logs answers {"accepted", "rejected"}; lines past the first 5,000 are rejected.',
  ],
  ["400", "Nothing in it could be read."],
  ["401", "No key."],
  ["403", "Not a live key, or logs are off for the app's team."],
  ["413", "Over 8 MiB, before or after decompression."],
  ["415", "A Content-Type the path does not take."],
  [
    "429",
    "Over the app's 60,000 lines a minute, or the team's daily cap; with Retry-After.",
  ],
  ["503", "Busy; with Retry-After."],
];

export default function SendLogsDoc() {
  const host = ingestHost();
  const recipes = logRecipes(placeholderValues(host));
  return (
    <Doc
      title="Send logs"
      lede="Every way in takes an app's key, and the lines land in that app."
      toc={[
        { id: "key", label: "The key" },
        ...recipes.map((r) => ({ id: r.id, label: r.title.split(":")[0] })),
        { id: "fields", label: "JSON fields" },
        { id: "answers", label: "Answers" },
      ]}
    >
      <section>
        <h2 id="key">The key</h2>
        <p>
          An app&apos;s key is the 32 characters of its DSN before the{" "}
          <code>@</code>, under the app&apos;s Keys. Send it as{" "}
          <code>Authorization: Bearer &lt;key&gt;</code>, as{" "}
          <code>X-Statoss-Key: &lt;key&gt;</code>, or as the password of HTTP
          Basic. The SDKs read it from the DSN. Each app&apos;s Logs tab has
          these snippets with its key filled in.
        </p>
        <p>
          Lines go to <code>https://{host}</code>. A script sends a{" "}
          <code>User-Agent</code> of its own: Python&apos;s <code>urllib</code>{" "}
          default is refused with a 403. What a team may keep is under{" "}
          <Link href="/docs/logs#limits" className="link">
            Limits and the daily cap
          </Link>
          .
        </p>
      </section>

      <LogRecipes recipes={recipes} className="" />

      <section>
        <h2 id="fields">JSON fields</h2>
        <p>
          A line sent as JSON, to <code>/logs</code>, is read like this. The
          drains&apos; own fields, such as Vercel&apos;s{" "}
          <code>projectName</code> and Fly&apos;s app name, become the service.
        </p>
        <table>
          <thead>
            <tr>
              <th>Column</th>
              <th>From</th>
            </tr>
          </thead>
          <tbody>
            {FIELDS.map(([column, from]) => (
              <tr key={column}>
                <td>{column}</td>
                <td>{from}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section>
        <h2 id="answers">Answers</h2>
        <table>
          <thead>
            <tr>
              <th>Status</th>
              <th>Means</th>
            </tr>
          </thead>
          <tbody>
            {ANSWERS.map(([status, means]) => (
              <tr key={status}>
                <td>
                  <code>{status}</code>
                </td>
                <td>{means}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p>
          OpenTelemetry senders get OTLP&apos;s own answers, with{" "}
          <code>partial_success</code> when some lines were dropped.
        </p>
      </section>
    </Doc>
  );
}
