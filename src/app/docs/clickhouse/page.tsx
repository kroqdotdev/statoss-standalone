import type { Metadata } from "next";
import Link from "next/link";
import { docsBase, docsIngestHost } from "@/components/docs/base";
import { Doc } from "@/components/docs/Doc";

export const metadata: Metadata = {
  title: "ClickHouse for errors and logs",
  description:
    "StatOSS keeps error events and log lines in ClickHouse: starting it beside the server with Docker Compose, using one of your own, and what each part holds.",
  alternates: { canonical: "/docs/clickhouse" },
};

export default function ClickHouseDoc() {
  const base = docsBase();
  return (
    <Doc
      title="ClickHouse"
      lede="Status pages, checks and on-call need nothing but the server's own SQLite file. Errors and logs need ClickHouse, which keeps millions of events and lines and searches them quickly."
      toc={[
        { id: "parts", label: "What goes where" },
        { id: "compose", label: "Beside StatOSS" },
        { id: "own", label: "A ClickHouse of your own" },
        { id: "intake", label: "The intake" },
        { id: "limits", label: "Limits and retention" },
      ]}
    >
      <section>
        <h2 id="parts">What goes where</h2>
        <p>
          Apps, their keys, issues, alert rules and releases live in
          StatOSS&apos;s own database. Every event and every log line goes to
          ClickHouse, in a database named <code>errors</code>. The intake is the
          small service that takes them from apps, checks their keys and writes
          them there.
        </p>
        <p>
          Until <code>CLICKHOUSE_URL</code> is set, the Errors and Logs screens
          in the dashboard say how to turn them on, and nothing else changes.
        </p>
      </section>

      <section>
        <h2 id="compose">Beside StatOSS</h2>
        <p>
          The Docker Compose file in the repository starts ClickHouse and the
          intake on the same server when asked for the <code>errors</code>{" "}
          profile:
        </p>
        <pre>
          <code>{`docker compose --profile errors up -d`}</code>
        </pre>
        <p>
          That sets <code>CLICKHOUSE_URL</code> for StatOSS by itself. The
          intake makes the database and its tables at every start. Keep
          ClickHouse&apos;s port, 8123, closed to the internet: only StatOSS and
          the intake talk to it.
        </p>
      </section>

      <section>
        <h2 id="own">A ClickHouse of your own</h2>
        <p>
          Another server or a hosted ClickHouse works the same. It has to be
          version 26.3 or newer. Set these for StatOSS and the intake, and give
          the user the right to create the database and its tables:
        </p>
        <pre>
          <code>{`CLICKHOUSE_URL=http://10.0.0.5:8123
CLICKHOUSE_USER=statoss
CLICKHOUSE_PASSWORD=...`}</code>
        </pre>
        <p>
          <code>deploy/errors/README.md</code> in the repository has an intake
          user that may only write, and ClickHouse&apos;s own backups.
        </p>
      </section>

      <section>
        <h2 id="intake">The intake</h2>
        <p>
          Apps send to the intake with a DSN or a key from the dashboard&apos;s
          Apps. Its address is this server&apos;s own, <code>{base}</code>,
          unless <code>INTAKE_URL</code> names another, and a DSN names its
          host, here <code>{docsIngestHost()}</code>. When the intake runs on a
          host of its own, put it behind the same proxy as StatOSS with a
          certificate for that name.
        </p>
        <p>
          <Link href="/docs/send-errors" className="link">
            Send errors
          </Link>{" "}
          and{" "}
          <Link href="/docs/send-logs" className="link">
            Send logs
          </Link>{" "}
          show what apps send.
        </p>
      </section>

      <section>
        <h2 id="limits">Limits and retention</h2>
        <p>
          How many errors a team may send a month, how long events are kept and
          the highest daily cap on logs are settings, under{" "}
          <Link href="/docs/settings#errors-and-logs" className="link">
            Errors and logs
          </Link>
          . A team sets its own daily cap and how long its lines are kept under
          Settings, Logs.
        </p>
      </section>
    </Doc>
  );
}
