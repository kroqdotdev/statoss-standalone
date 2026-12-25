import Link from "next/link";
import { isAdmin } from "@/lib/admin";
import { env } from "@/lib/env";
import { getSession } from "@/lib/session";
import { EmptyState } from "./EmptyState";

/** Whether this server keeps no errors and logs: they need ClickHouse. */
export function errorsOff(): boolean {
  return env.clickhouseUrl === undefined;
}

/** The line a small place (a widget, a side panel) says it with. */
export const ERRORS_OFF_LINE = "Errors and logs are off on this server.";

/**
 * What Issues, Logs, Events, Releases, an app's setup and dashboards say
 * on a server without ClickHouse: that errors and logs are off, and for
 * the admin what turns them on. Everyone else is told to ask the admin.
 */
export async function ErrorsOff({ className = "" }: { className?: string }) {
  const session = await getSession();
  const admin = session !== null && isAdmin(session.user);
  return (
    <EmptyState
      title="Errors and logs are off on this server"
      className={className}
      action={
        admin && (
          <Link href="/docs/clickhouse" className="btn-secondary btn-sm">
            Set up ClickHouse
          </Link>
        )
      }
    >
      {admin ? (
        <>
          They are kept in ClickHouse, and <code>CLICKHOUSE_URL</code> is not
          set. Start ClickHouse and the intake beside StatOSS with{" "}
          <code>docker compose --profile errors up -d</code>, or set{" "}
          <code>CLICKHOUSE_URL</code>, <code>CLICKHOUSE_USER</code> and{" "}
          <code>CLICKHOUSE_PASSWORD</code> for a ClickHouse of your own. Then
          restart StatOSS.
        </>
      ) : (
        <>
          This server has no ClickHouse, where errors and logs are kept. Ask the
          person who runs it to turn them on.
        </>
      )}
    </EmptyState>
  );
}
