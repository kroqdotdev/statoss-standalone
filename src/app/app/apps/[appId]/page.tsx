import { requireTeam } from "@/lib/session";
import { ErrorsOff, errorsOff } from "@/components/app/ErrorsOff";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { AppAside } from "@/components/app/apps/AppAside";
import { AppFigures, EventFilterForm } from "@/components/app/apps/AppFigures";
import { AppKeys } from "@/components/app/apps/AppKeys";
import { RecentIssues } from "@/components/app/apps/RecentIssues";
import { SetupChecklist } from "@/components/app/apps/SetupChecklist";
import { FilterBar } from "@/components/app/FilterBar";
import { getDrizzle } from "@/db";
import { setupProgress, type Search } from "@/lib/app-dashboard";
import { eventFilter, readAppView } from "@/lib/app-dashboard-events";
import { appSchema } from "@/lib/app-schema";
import { environmentsOf, teamApp } from "@/lib/apps";
import { clickhouse } from "@/lib/clickhouse";
import { areaContext } from "@/lib/filters-server";
import { projectPath } from "@/lib/scope";
import { canManage } from "@/lib/teams";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "App" };

/** The sheets in the main column, the rail beside them from 1024px. */
const COLUMNS =
  "grid grid-cols-[minmax(0,1fr)] gap-x-10 gap-y-10 lg:grid-cols-[minmax(0,1fr)_17.5rem] xl:grid-cols-[minmax(0,1fr)_20rem]";

/**
 * An app's home. Until its first event that is its setup: the keys, the
 * steps, and what stands beside them. From then on it is its figures for
 * the environment and range picked, its recent
 * issues, and one line for a setup step still open; the keys and the steps
 * are under Setup. The lists are on sheets; what stands beside them is a
 * rail on the paper.
 */
export default async function AppPage(props: PageProps<"/app/apps/[appId]">) {
  const { appId } = await props.params;
  const { session, team } = await requireTeam();
  const db = getDrizzle();
  const a = teamApp(db, team.id, appId);
  if (!a) notFound();
  const base = `/app/apps/${a.id}`;
  const manager = canManage(team);
  const schema = appSchema(db, a);
  const progress = setupProgress(db, a);
  // eslint-disable-next-line react-hooks/purity
  const now = Date.now();
  const aside = (
    <AppAside app={a} schema={schema} teamId={team.id} manager={manager} />
  );

  if (errorsOff())
    return (
      <div className={COLUMNS}>
        <div className="min-w-0">
          <ErrorsOff />
        </div>
        {aside}
      </div>
    );

  if (a.firstEventAt === null)
    return (
      <div className={COLUMNS}>
        <div className="min-w-0">
          <AppKeys app={a} manager={manager} />
          <section aria-labelledby="setup" className="mt-10">
            <h2 id="setup" className="display-sm text-[1.25rem]">
              Setup
            </h2>
            <SetupChecklist app={a} progress={progress} now={now} />
          </section>
          <RecentIssues app={a} now={now} className="mt-10" />
        </div>
        {aside}
      </div>
    );

  const params = (await props.searchParams) as Search;
  const context = await areaContext(team.id, session.user.id, params);
  const filter = eventFilter(schema, params);
  const view = await readAppView(
    clickhouse(),
    db,
    a,
    context.filter,
    filter,
    now,
  );
  return (
    <div>
      <FilterBar
        filter={context.filter}
        environments={environmentsOf(db, [a.id])}
        apps={[]}
        appPicker={false}
      />
      <EventFilterForm path={base} params={params} filter={filter} />
      <AppFigures
        view={view}
        issuesHref={
          a.projectId
            ? `${projectPath(a.projectId, "issues")}?apps=${a.id}`
            : `/app/issues?apps=${a.id}`
        }
      />
      <div className={`mt-10 ${COLUMNS}`}>
        <RecentIssues app={a} now={view.now} />
        {aside}
      </div>
      {progress.open && (
        <p className="text-muted mt-10 text-[13.5px]">
          {progress.open}{" "}
          <Link href={`${base}/setup`} className="link">
            Setup
          </Link>
        </p>
      )}
    </div>
  );
}
