import type { Metadata } from "next";
import Link from "next/link";
import { Doc } from "@/components/docs/Doc";
import { LogRecipes } from "@/components/docs/LogRecipes";
import { docsBase } from "@/components/docs/base";
import { ingestHost, PLATFORMS, type Platform } from "@/lib/apps";
import { env } from "@/lib/env";
import {
  ERRORS_APP_RATE_PER_MINUTE,
  ERRORS_RATE_PER_MINUTE,
} from "@/lib/errors-sync";
import type { LogRecipe } from "@/lib/log-recipes";

export const metadata: Metadata = {
  title: "Send errors: DSN, @statoss/sdk, any Sentry SDK",
  description:
    "Sending errors to StatOSS: the DSN, @statoss/sdk, the Python and Rust statoss packages, any Sentry SDK, and moving from Sentry with sentry-cli.",
  alternates: { canonical: "/docs/send-errors" },
};

/** One way in, with its place in the contents. */
interface Way {
  recipe: LogRecipe;
  label: string;
}

/** A platform the setup page offers, as its page shows it, the DSN a placeholder. */
function platformWay(p: Platform, dsn: string): Way {
  return {
    label: p.id === "python" ? "Python (Sentry SDK)" : p.name,
    recipe: {
      id: `sdk-${p.id}`,
      title: `${p.name}: ${p.sdk}`,
      note:
        p.id === "rust"
          ? "Over the sentry crate; it takes the crate's options."
          : undefined,
      blocks: [{ code: p.install }, { code: p.snippet.replaceAll("DSN", dsn) }],
    },
  };
}

/** The Python statoss package: sentry-sdk with the app's own levels and categories. */
function statossPython(dsn: string): Way {
  return {
    label: "Python (statoss)",
    recipe: {
      id: "sdk-statoss-python",
      title: "Python: statoss",
      note: "Over sentry-sdk; it takes sentry-sdk's options.",
      blocks: [
        { code: "pip install statoss" },
        {
          code: `import statoss

statoss.init(
    dsn="${dsn}",
    environment="production",
)`,
        },
      ],
    },
  };
}

function sentryCli(base: string): string {
  return `export SENTRY_URL=${base}
export SENTRY_AUTH_TOKEN=<a StatOSS API key that writes>
export SENTRY_ORG=statoss
export SENTRY_PROJECT=<the app's slug>`;
}

function tunnelRoute(origin: string, host: string): string {
  return `// POST /monitoring on your server: sets the real DSN, sends the envelope on.
export async function POST(request: Request) {
  const body = await request.text();
  const end = body.indexOf("\\n");
  const header = JSON.parse(body.slice(0, end === -1 ? undefined : end));
  header.dsn = process.env.STATOSS_DSN; // https://<key>@${host}/<app number>
  const rest = end === -1 ? "" : body.slice(end);
  // 42 is the app number.
  const res = await fetch("${origin}/api/42/envelope/", {
    method: "POST",
    body: JSON.stringify(header) + rest,
  });
  const headers = new Headers();
  for (const name of ["retry-after", "x-sentry-rate-limits"]) {
    const value = res.headers.get(name);
    if (value) headers.set(name, value);
  }
  return new Response(null, { status: res.status, headers });
}`;
}

function tunnelInit(host: string): string {
  return `// In the page: a placeholder key and the app's number.
import * as Sentry from "@sentry/browser";

Sentry.init({
  dsn: "https://placeholder@${host}/42",
  tunnel: "/monitoring",
});

// With @statoss/sdk, a transport that posts to the same route.
import * as StatOSS from "@statoss/sdk";

StatOSS.init({
  dsn: "https://placeholder@${host}/42",
  transport: async (request) => {
    const res = await fetch("/monitoring", {
      method: "POST",
      body: request.body,
      keepalive: request.keepalive,
    });
    return { status: res.status, headers: res.headers };
  },
});`;
}

function answers(): Array<[string, string]> {
  return [
    ["200", 'Read. Answers {"id"} with the event\'s id, or {}.'],
    ["400", "Not an envelope, or a body that does not decompress."],
    ["401", "No key."],
    [
      "403",
      "Not a live key, not the app's, or a website the key does not allow.",
    ],
    ["413", "Over 8 MiB, before or after decompression."],
    ["415", "A Content-Encoding other than gzip, deflate, br or zstd."],
    [
      "429",
      `Over the key's events a minute (${ERRORS_RATE_PER_MINUTE.toLocaleString("en")} at most), the app's events a minute (${ERRORS_APP_RATE_PER_MINUTE.toLocaleString("en")}, all its keys together), the app's share of the month or the team's month; with Retry-After and X-Sentry-Rate-Limits.`,
    ],
    ["503", "Busy, or starting."],
  ];
}

export default function SendErrorsDoc() {
  const host = ingestHost();
  const origin = env.intakeUrl;
  const dsn = `${origin.startsWith("http:") ? "http" : "https"}://<key>@${host}/<app number>`;
  const ways = PLATFORMS.flatMap((p) =>
    p.id === "python"
      ? [statossPython(dsn), platformWay(p, dsn)]
      : [platformWay(p, dsn)],
  );
  return (
    <Doc
      title="Send errors"
      lede="Any Sentry SDK sends to StatOSS with an app's DSN, as do @statoss/sdk, the Python statoss package and the Rust statoss crate."
      toc={[
        { id: "dsn", label: "The DSN" },
        ...ways.map((w) => ({ id: w.recipe.id, label: w.label })),
        { id: "protect-a-browser-dsn", label: "Protecting a browser DSN" },
        { id: "sentry", label: "Moving from Sentry" },
        { id: "answers", label: "Answers" },
      ]}
    >
      <section>
        <h2 id="dsn">The DSN</h2>
        <p>
          An app is made in a project in the dashboard. Each of its keys is a
          DSN, listed under the app&apos;s Keys:
        </p>
        <pre>
          <code>{dsn}</code>
        </pre>
        <p>
          Any Sentry SDK takes it where Sentry&apos;s DSN goes, and sends to{" "}
          <code>/api/&lt;app number&gt;/envelope/</code> or <code>/store/</code>{" "}
          as it does for Sentry. Browsers may send from any website, unless the
          key lists the ones it allows. A revoked key&apos;s events are refused.
          The app&apos;s Set up page has these snippets with its DSN filled in.
        </p>
        <p>
          What is kept, and for how long, is on{" "}
          <Link href="/docs/errors" className="link">
            Errors
          </Link>
          .
        </p>
      </section>

      <LogRecipes recipes={ways.map((w) => w.recipe)} className="" />

      <section>
        <h2 id="protect-a-browser-dsn">Protecting a browser DSN</h2>
        <p>
          A DSN in a web page is public, as it is with Sentry: anyone who reads
          the page can send events with it. Three settings limit what they can
          do. They are under the app&apos;s Settings, Keys and Monthly errors,
          and in the API and MCP as <code>allowedWebsites</code>,{" "}
          <code>ratePerMinute</code> and <code>errorsShare</code>.
        </p>
        <ul>
          <li>
            <strong>Allowed websites</strong>, per key. Host names such as{" "}
            <code>example.com</code>, or <code>*.example.com</code> for the
            hosts below it (not <code>example.com</code> itself). A wildcard for
            a public suffix such as <code>*.co.uk</code> is refused;{" "}
            <code>*.vercel.app</code> is not, for preview deployments. A request
            whose <code>Origin</code>, or <code>Referer</code> when it has no
            Origin, names another host gets 403 and counts as filtered,{" "}
            <code>origin_not_allowed</code>. A request with neither header, as a
            server SDK sends it, is taken: the list keeps other websites from
            using the key, and does not stop a script that leaves the headers
            out. Empty allows any website.
          </li>
          <li>
            <strong>Events a minute</strong>, per key: 10 to{" "}
            {ERRORS_RATE_PER_MINUTE.toLocaleString("en")}. Past it the key gets
            429, and the app&apos;s other keys are not held back. The app&apos;s
            keys together send at most{" "}
            {ERRORS_APP_RATE_PER_MINUTE.toLocaleString("en")} a minute.
          </li>
          <li>
            <strong>Share of the team&apos;s monthly errors</strong>, per app:
            1% to 100%, 50% unless set. Past its share the app gets 429 (
            <code>app_quota</code>) until the month turns, and the team&apos;s
            other apps, a server&apos;s for one, keep sending. The team&apos;s
            own quota still holds. A team with one app is not held by it: the
            share only guards the other apps.
          </li>
        </ul>
        <p>
          Against a script that leaves the headers out, the rate and the share
          are what hold: a flood stops at the key&apos;s rate, and at the
          app&apos;s share of the month instead of the whole team&apos;s.
        </p>
        <h3 id="tunnel">Keeping the DSN off the page</h3>
        <p>
          Sentry&apos;s browser SDKs take a <code>tunnel</code> option, a URL on
          your own site that the SDK posts its envelopes to.{" "}
          <code>@statoss/sdk</code> has no such option; its{" "}
          <code>transport</code> option does the same. Your route sends the
          envelope on to <code>/api/&lt;app number&gt;/envelope/</code>. Intake
          takes the key from the envelope&apos;s first line, its{" "}
          <code>dsn</code>, when the request carries none, so the route sets the
          real DSN there and the page holds a placeholder with the same app
          number. A request from your server names no website, so it passes the
          allowed websites.
        </p>
        <pre>
          <code>{tunnelRoute(origin, host)}</code>
        </pre>
        <pre>
          <code>{tunnelInit(host)}</code>
        </pre>
      </section>

      <section>
        <h2 id="sentry">Moving from Sentry</h2>
        <p>
          Set the SDK&apos;s DSN to the app&apos;s; the rest of the code stays
          as it is. Tags, fingerprints, releases and environments work as they
          do with Sentry.
        </p>
        <p>
          sentry-cli uploads source maps, makes and finalizes releases and
          records deploys against StatOSS with these settings:
        </p>
        <pre>
          <code>{sentryCli(docsBase())}</code>
        </pre>
        <p>
          The key names the team; the organization can be any name. The commands
          are on{" "}
          <Link href="/docs/errors#source-maps" className="link">
            Errors, Source maps
          </Link>
          . Not served: <code>projects list</code>,{" "}
          <code>organizations list</code>, <code>releases set-commits</code>,
          listing a release&apos;s deploys, and <code>releases list</code>{" "}
          without a project. Checked with sentry-cli 2.58 and 3.8.
        </p>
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
            {answers().map(([status, means]) => (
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
          Errors answer as Sentry&apos;s do, so the SDKs back off on a 429 until
          Retry-After.
        </p>
      </section>
    </Doc>
  );
}
