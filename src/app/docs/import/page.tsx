import type { Metadata } from "next";
import Link from "next/link";
import { Doc } from "@/components/docs/Doc";

export const metadata: Metadata = {
  title: "Import from Uptime Kuma, UptimeRobot, Better Stack, Statuspage",
  description:
    "Moving to StatOSS from Uptime Kuma, UptimeRobot, Better Stack, Statuspage or a CSV: what to export there and what it becomes here. Subscribers come in from a CSV.",
  alternates: { canonical: "/docs/import" },
};

export default function ImportDoc() {
  return (
    <Doc
      title="Importing"
      lede="Paste what the other service exports, see what it becomes, tick what you want. Under Monitors, Import from another service."
      toc={[
        { id: "kuma", label: "Uptime Kuma" },
        { id: "uptimerobot", label: "UptimeRobot" },
        { id: "betterstack", label: "Better Stack" },
        { id: "statuspage", label: "Statuspage" },
        { id: "csv", label: "Any CSV" },
        { id: "after", label: "After importing" },
        { id: "subscribers", label: "Subscribers" },
      ]}
    >
      <section>
        <h2 id="kuma">Uptime Kuma</h2>
        <p>
          Uptime Kuma is imported on the server, not in the dashboard.{" "}
          <code>import-kuma</code> reads the SQLite database of Uptime Kuma 1.23
          or 2.x, or a Kuma 1 JSON backup, and with <code>--apply</code> makes
          its pages and monitors here. Stop StatOSS, mount Kuma&apos;s data
          folder read-only into a container of the image, and start StatOSS
          again:
        </p>
        <pre>
          <code>{`docker compose stop statoss
docker compose run --rm -v uptime-kuma:/kuma:ro statoss import-kuma --apply /kuma
docker compose start statoss`}</code>
        </pre>
        <p>
          Kuma keeps <code>kuma.db</code> in its data folder,{" "}
          <code>/app/data</code> in its container, often on a volume called{" "}
          <code>uptime-kuma</code>. For a folder on the host, use{" "}
          <code>-v /path/to/kuma/data:/kuma:ro</code>. Without{" "}
          <code>--apply</code> it prints a <code>config.yaml</code> instead, and{" "}
          <code>--env</code> prints the secrets that file refers to, for{" "}
          <code>.env</code>. It says on the terminal what came across and what
          did not.
        </p>
      </section>

      <section>
        <h2 id="uptimerobot">UptimeRobot</h2>
        <p>
          Either the CSV export from the dashboard or the JSON the API&apos;s{" "}
          <code>getMonitors</code> call returns. HTTP and keyword monitors
          become HTTP monitors (with the keyword and its must-contain or
          must-not rule), ping becomes ping, port becomes TCP with the port, and
          heartbeat becomes a heartbeat with the same period. A heartbeat gets a
          new ping URL here; the job that pings it has to be pointed at it.
        </p>
      </section>

      <section>
        <h2 id="betterstack">Better Stack</h2>
        <p>
          The JSON the monitors API returns (<code>{"{ data: [...] }"}</code>),
          which is at{" "}
          <code>https://incidents.betterstack.com/api/v6/monitors</code> with an
          Incidents API token, up to 250 monitors a page with{" "}
          <code>?per_page=250</code>. Status, keyword and expected-status
          monitors become HTTP monitors, ping becomes ping, TCP, UDP, SMTP, POP
          and IMAP become TCP with the port, DNS becomes an A lookup, and a
          response-time threshold comes along as the slow threshold. Playwright
          monitors become plain HTTP checks of their URL, with a note saying so.
          Heartbeats are not in that list and are not imported: make them again
          here and point each job at its new URL.
        </p>
      </section>

      <section>
        <h2 id="statuspage">Statuspage</h2>
        <p>
          Two exports, from the API or the page&apos;s own JSON: the components
          list and the incidents list. Components become components here, in the
          groups they had, with their current state. Incidents and scheduled
          maintenance become past incidents on the page, with every update and
          its time. Impact maps minor to degraded, major to partial and critical
          to major.
        </p>
      </section>

      <section>
        <h2 id="csv">Any CSV</h2>
        <p>
          A header row with a URL column is enough; name, type, port and keyword
          columns are read when present. Commas, semicolons or tabs work as the
          separator, but a file has to use one of them: a semicolon inside an
          unquoted comma-separated cell breaks the row, so quote such cells.
        </p>
      </section>

      <section>
        <h2 id="after">After importing</h2>
        <p>
          Monitors are added in the order they came, up to the server&apos;s
          limit for a page; components never count. The first checks run within
          a minute. Nothing is removed from the other service.
        </p>
      </section>

      <section>
        <h2 id="subscribers">Subscribers</h2>
        <p>
          A page&apos;s subscribers come in from a CSV with an email column, as
          Statuspage, Instatus and Better Stack export it, or from one address
          per line. The owner or an admin imports them on the Subscribers tab;{" "}
          <Link href="/docs/subscribers#import" className="link">
            Subscribers
          </Link>{" "}
          has what the import does and its limits.
        </p>
      </section>
    </Doc>
  );
}
