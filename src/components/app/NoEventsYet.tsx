import Link from "next/link";
import type { App } from "@/db/schema";
import type { Marker } from "@/lib/projects";
import { AppTag } from "./AppMark";
import { EmptyState } from "./EmptyState";

/**
 * What Issues, Explore and Dashboards say before any error has come in:
 * one sentence and a new app on a sheet, then the apps to set up, each
 * with its snippet a click away.
 */
export function NoEventsYet({
  apps,
  marker,
  what,
  manager,
  projectId,
}: {
  apps: App[];
  marker: Marker;
  what: string;
  /** Inside a project: a new app is made in it. */
  projectId?: string;
  /** Owners and admins make apps; the others only read. */
  manager: boolean;
}) {
  const waiting = apps.filter((a) => a.firstEventAt === null);
  return (
    <section className="mt-8">
      <EmptyState
        title="No errors yet"
        action={
          (manager || apps[0]) && (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
              {manager && (
                <Link
                  href={
                    projectId
                      ? `/app/apps/new?project=${encodeURIComponent(projectId)}`
                      : "/app/apps/new"
                  }
                  className="btn-secondary btn-sm"
                >
                  New app
                </Link>
              )}
              {apps[0] && (
                <Link
                  href={`/app/apps/${apps[0].id}/sample`}
                  className="link text-[14px]"
                >
                  View a sample error
                </Link>
              )}
            </div>
          )
        }
      >
        {what} once an app sends its first error.
      </EmptyState>
      {waiting.length > 0 && (
        <ul aria-label="Apps to set up" className="sheet sheet-list mt-4">
          {waiting.slice(0, 8).map((a) => (
            <li
              key={a.id}
              className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-[14.5px] lg:px-5"
            >
              <AppTag
                mark={marker.ofApp(a)}
                name={a.name}
                className="font-medium"
              />
              <Link href={`/app/apps/${a.id}/setup`} className="link">
                Set up
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
