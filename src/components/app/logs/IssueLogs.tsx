import Link from "next/link";
import type { Db } from "@/db";
import type { App } from "@/db/schema";
import { issueLogs, type IssueLogs } from "@/lib/logs";
import { problemOf } from "@/lib/logs-area";
import { allScope, areaPath, projectPath } from "@/lib/scope";
import { LogList } from "./LogList";

/**
 * An issue's logs: the lines of its shown
 * event's trace across the team's apps, else its app's lines in the five
 * minutes before the event, with the search that finds them in Logs:
 * inside the app's project, or with every project when the trace's lines
 * come from other projects too.
 */

const DAY = 24 * 60 * 60_000;
const BEFORE = 5 * 60_000;

export type IssueLogLines =
  | {
      ok: true;
      value: IssueLogs;
      appNames: Record<string, string>;
      /** The Logs address that holds every line shown. */
      path: string;
      /** Each app's own Logs address: its project's. */
      appPaths: Record<string, string>;
    }
  | { ok: false; message: string };

export async function issueLogLines(
  db: Db,
  teamId: string,
  app: App,
  hashes: string[],
  eventId: string | null,
): Promise<IssueLogLines> {
  const team = allScope(db, teamId);
  const apps = team.apps;
  try {
    const value = await issueLogs(db, app, hashes, {
      eventId,
      apps: apps.filter((a) => a.id !== app.id),
    });
    const projectOf = new Map(apps.map((a) => [a.id, a.projectId]));
    // Inside the issue's project while every line is one of its apps'.
    const inside =
      team.marker.project(app.projectId) !== undefined &&
      value.logs.every((l) => projectOf.get(l.appId) === app.projectId);
    return {
      ok: true,
      value,
      appNames: Object.fromEntries(apps.map((a) => [a.id, a.name])),
      path:
        inside && app.projectId
          ? projectPath(app.projectId, "logs")
          : areaPath(team, "logs"),
      appPaths: Object.fromEntries(
        apps.flatMap((a) =>
          team.marker.project(a.projectId)
            ? [[a.id, projectPath(a.projectId!, "logs")]]
            : [],
        ),
      ),
    };
  } catch (err) {
    return { ok: false, message: problemOf(err).message };
  }
}

/** The Logs search that finds an issue's lines: a trace's at `path`, an app's in its project. */
function searchHref(
  app: App,
  found: IssueLogs,
  path: string,
  appPaths: Record<string, string>,
): string | null {
  const e = found.event;
  if (!e) return null;
  const at = Date.parse(e.time);
  if (found.by === "trace")
    return `${path}?${new URLSearchParams({
      q: `trace:${e.traceId}`,
      apps: "all",
      env: "",
      from: String(at - DAY),
      to: String(at + DAY),
    })}`;
  return `${appPaths[app.id] ?? path}?${new URLSearchParams({
    apps: app.id,
    env: e.environment,
    from: String(at - BEFORE),
    to: String(at + 1),
  })}`;
}

export function IssueLogsSection({
  logs,
  app,
  now,
}: {
  logs: IssueLogLines;
  app: App;
  now: number;
}) {
  const href = logs.ok
    ? searchHref(app, logs.value, logs.path, logs.appPaths)
    : null;
  return (
    <section className="mt-8">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h2 className="text-[15px] font-medium">Logs</h2>
        {href && (
          <Link href={href} className="link text-[13.5px]">
            Open in Logs
          </Link>
        )}
      </div>
      {!logs.ok ? (
        <p className="text-muted mt-2 text-[14px]">{logs.message}</p>
      ) : (
        <>
          {logs.value.by && (
            <p className="text-muted mt-1 text-[13px]">
              {logs.value.by === "trace"
                ? "Lines of its trace."
                : "Its app's lines in the five minutes before it."}
            </p>
          )}
          {/* The sheet the lines are on scrolls within its own height. */}
          <div className="mt-2">
            <LogList
              initial={logs.value.logs}
              more={false}
              scope={{ apps: app.id, env: "", q: "", from: 0, to: 0 }}
              tailAfter={null}
              now={now}
              appNames={logs.appNames}
              path={logs.path}
              appPaths={logs.appPaths}
              // Its own scroll from a tablet up; on a phone it would trap the page's.
              listClassName="sm:max-h-[30rem] sm:overflow-y-auto"
              empty={
                <p className="text-muted text-[14px]">
                  {logs.value.event
                    ? "No lines."
                    : "No event kept for this issue."}
                </p>
              }
            />
          </div>
        </>
      )}
    </section>
  );
}
