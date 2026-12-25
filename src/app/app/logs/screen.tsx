import { requireTeam } from "@/lib/session";
import { ErrorsOff, errorsOff } from "@/components/app/ErrorsOff";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { AppTag } from "@/components/app/AppMark";
import { EmptyState } from "@/components/app/EmptyState";
import { FilterBar } from "@/components/app/FilterBar";
import { FILTER_ROW, Folded } from "@/components/app/FilterFold";
import { PageHeader } from "@/components/app/PageHeader";
import { SavedViews } from "@/components/app/SavedViews";
import { SegmentedLinks } from "@/components/app/SegmentedLinks";
import { SheetSection } from "@/components/app/Sheet";
import { LocalWindow } from "@/components/LocalTime";
import {
  LogFacetList,
  LogPatternList,
  type FacetOwner,
} from "@/components/app/logs/LogFacets";
import { LogList } from "@/components/app/logs/LogList";
import { CreateLogAlert, FacetsDrawer } from "@/components/app/logs/LogsTools";
import { LogVolumeChart } from "@/components/app/logs/LogVolumeChart";
import { getDrizzle } from "@/db";
import { deployMarkers } from "@/lib/app-dashboard";
import { QUERY_MAX, type LogQuery } from "@/lib/log-query";
import {
  LOG_DEFAULT_RANGE,
  LOG_RANGES,
  logFacets,
  logPatterns,
  logRangeMs,
  logVolume,
  readLogSearch,
  searchLogs,
  tailLogs,
  type LogFacets,
  type LogList as Found,
  type LogPattern,
  type LogVolume,
} from "@/lib/logs";
import { appsWithLogs, logsContext, problemOf } from "@/lib/logs-area";
import { areaHref, projectCounts, zoomOut, type Params } from "@/lib/logs-view";
import {
  VIEW_NAME_MAX,
  listViews,
  viewAddress,
  type ViewFilters,
} from "@/lib/saved-views";
import { areaPath, projectPath, scopeOf, soleProjectPath } from "@/lib/scope";
import { canManage } from "@/lib/teams";
import { isShown, viewsIn } from "@/lib/view-links";

/**
 * Logs, as /app/logs shows them for every project and
 * /app/projects/<id>/logs for one. Every address the page builds hangs
 * off the scope's; the lines a row belongs to are told apart by app
 * inside a project, and by project with every one.
 */

type RawParams = Record<string, string | string[] | undefined>;

function one(v: string | string[] | undefined): string {
  return (Array.isArray(v) ? v[0] : v) ?? "";
}

/** What a read gave, or the line that says why it did not. */
type Read<T> = { ok: true; value: T } | { ok: false; message: string };

async function settle<T>(p: Promise<T> | null): Promise<Read<T> | null> {
  if (!p) return null;
  try {
    return { ok: true, value: await p };
  } catch (err) {
    return { ok: false, message: problemOf(err).message };
  }
}

export async function LogsScreen({
  params: raw,
  projectId,
}: {
  /** The address's search. */
  params: RawParams;
  /** The project in the address; left out for every project. */
  projectId?: string;
}) {
  const { session, team } = await requireTeam();
  const db = getDrizzle();
  const area = scopeOf(db, team.id, projectId);
  if (!area) notFound();
  // A team with one project has no list of all of them: it opens there.
  const sole = soleProjectPath(area, "logs", raw);
  if (sole) redirect(sole);
  if (errorsOff())
    return (
      <div data-page="wide">
        <PageHeader
          crumbs={
            area.project
              ? [{ href: area.base, label: area.project.name }]
              : undefined
          }
          title="Logs"
        />
        <ErrorsOff className="mt-8" />
      </div>
    );
  const path = areaPath(area, "logs");
  /** With every project, lines and facets say their project. */
  const all = area.project === null;
  // A saved view opens as the address it keeps.
  const viewId = one(raw.view);
  if (viewId) {
    const to = viewAddress(db, team.id, "logs", viewId);
    if (to) redirect(to);
  }
  const ctx = await logsContext(team.id, session.user.id, raw, area);
  const params: Params = {};
  for (const [k, v] of Object.entries(raw))
    if (k !== "view" && one(v) !== "") params[k] = one(v);
  const q = one(raw.q).slice(0, QUERY_MAX);
  const tab = one(raw.tab) === "patterns" ? "patterns" : "lines";
  // eslint-disable-next-line react-hooks/purity
  const now = Date.now();
  const win = ctx.window ?? { from: now - logRangeMs(ctx.range), to: now };
  const live = ctx.window === null && tab === "lines";

  let query: LogQuery | null = null;
  let searchError: string | null = null;
  try {
    query = readLogSearch(q);
  } catch (err) {
    searchError = problemOf(err).message;
  }
  const apps = ctx.chosen;
  const scope = { apps, environment: ctx.env, query };
  const asking = query !== null && apps.length > 0;
  const [volume, found, facets, tail, patterns] = await Promise.all([
    settle<LogVolume>(asking ? logVolume({ ...scope, ...win, now }) : null),
    settle<Found>(
      asking && tab === "lines"
        ? searchLogs(db, { ...scope, ...win, now })
        : null,
    ),
    settle<LogFacets>(asking ? logFacets({ ...scope, ...win, now }) : null),
    settle(asking && live ? tailLogs(db, { ...scope, limit: 1 }) : null),
    settle<{ patterns: LogPattern[] }>(
      asking && tab === "patterns"
        ? logPatterns({ ...scope, ...win, now })
        : null,
    ),
  ]);
  // One line for the area when its reads failed: the first one's.
  const failed = [volume, found, patterns].find((r) => r && !r.ok) as
    { ok: false; message: string } | undefined;
  const searched = (query?.clauses.length ?? 0) > 0;
  // With nothing in the range and no search: have the apps ever sent a line?
  const silent =
    asking &&
    !failed &&
    !searched &&
    volume?.ok &&
    volume.value.total === 0 &&
    (!found || (found.ok && found.value.logs.length === 0));
  const withLogs = silent ? await appsWithLogs(apps) : null;
  const waiting =
    withLogs === null ? [] : apps.filter((a) => !withLogs.has(a.num));

  const facetEnvs = facets?.ok
    ? facets.value.environments.map((e) => e.value).filter((e) => e !== "")
    : [];
  const environments = [
    ...new Set([
      ...ctx.environments,
      ...facetEnvs,
      ...(ctx.env ? [ctx.env] : []),
    ]),
  ].sort();

  // The page as a view keeps it: a window of its own is not kept.
  const filters: ViewFilters = {
    apps: ctx.pick,
    environment: ctx.env,
    ...(ctx.window ? {} : { range: ctx.range }),
    ...(area.project ? { project: area.project.id } : {}),
  };
  const views = viewsIn(
    listViews(db, team.id, "logs"),
    area.project?.id ?? null,
    (id) => ctx.marker.project(id) !== undefined,
    area.projects.length === 1,
  ).map((v) => ({
    id: v.id,
    name: v.name,
    shown: isShown(v, { area: "logs", query: q, filters }),
  }));
  const appNames = Object.fromEntries(ctx.apps.map((a) => [a.id, a.name]));
  const projectOf = (appId: string) =>
    ctx.marker.project(ctx.apps.find((a) => a.id === appId)?.projectId);
  // Marks on the rows only where the list holds more than one app's
  // lines: the app's inside a project, its project's with every project.
  const appMarks =
    apps.length > 1
      ? Object.fromEntries(
          ctx.apps.map((a) => {
            const p = all ? ctx.marker.project(a.projectId) : undefined;
            return [a.id, p ? ctx.marker.ofProject(p) : ctx.marker.ofApp(a)];
          }),
        )
      : {};
  // With every project: each app's project, for a row's title and the
  // open line, and its Logs, where a link about one app goes.
  const projectNames: Record<string, string> = {};
  const appPaths: Record<string, string> = {};
  if (all)
    for (const a of ctx.apps) {
      const p = ctx.marker.project(a.projectId);
      if (!p) continue;
      projectNames[a.id] = p.name;
      appPaths[a.id] = projectPath(p.id, "logs");
    }
  // Whose the lines are, beside the list: a row an app inside a project;
  // with every project a row a project, its apps' lines summed, opening
  // that project's Logs with the same search and time. With one app among
  // the lines there is nothing to tell apart.
  const counted =
    facets?.ok && facets.value.apps.length > 1 ? facets.value : null;
  const appOwner = (appId: string, slug: string, count: number): FacetOwner => {
    const a = ctx.apps.find((x) => x.id === appId);
    const name = a?.name ?? slug;
    return {
      key: appId,
      name,
      mark: a ? ctx.marker.ofApp(a) : undefined,
      count,
      href: areaHref(path, params, { apps: appId }),
      title: `Only ${name}`,
    };
  };
  const slugOf = (appId: string) =>
    counted?.apps.find((a) => a.appId === appId)?.appSlug ?? "";
  const owners: FacetOwner[] = !counted
    ? []
    : all
      ? projectCounts(counted.apps, (id) => projectOf(id)?.id).map((o) => {
          const p = ctx.marker.project(o.projectId);
          return p
            ? {
                key: p.id,
                name: p.name,
                mark: ctx.marker.ofProject(p),
                count: o.count,
                href: areaHref(projectPath(p.id, "logs"), params, {
                  apps: null,
                }),
                title: `Logs in ${p.name}`,
              }
            : appOwner(o.appId ?? "", slugOf(o.appId ?? ""), o.count);
        })
      : counted.apps.map((a) => appOwner(a.appId, a.appSlug, a.count));
  const out = ctx.window ? zoomOut(ctx.window, now) : null;
  const tabHref = (t: "lines" | "patterns") =>
    areaHref(path, params, { tab: t === "lines" ? null : t });

  // None of the apps has ever sent a line: where to send them, alone.
  const neverSent = waiting.length > 0 && waiting.length === apps.length;
  const empty = (
    <EmptyState
      action={
        searched ? (
          <Link
            href={areaHref(path, params, { q: null })}
            className="btn-secondary btn-sm"
          >
            Clear the search
          </Link>
        ) : undefined
      }
    >
      {searched ? "No lines match." : "No lines in this time."}
    </EmptyState>
  );

  return (
    // The wide frame: a line is read across, time to message.
    <div data-page="wide">
      <PageHeader
        crumbs={
          area.project
            ? [{ href: area.base, label: area.project.name }]
            : undefined
        }
        title="Logs"
        actions={
          canManage(team) ? (
            <CreateLogAlert
              apps={apps.map((a) => ({ id: a.id, name: a.name }))}
              q={q}
            />
          ) : undefined
        }
      />
      {/* On a phone the apps, the search and "Filters" stay; the
          environment, the range and Views are behind it. */}
      <div className={FILTER_ROW}>
        <FilterBar
          filter={{ apps: ctx.pick, env: ctx.env, range: "24h" }}
          environments={environments}
          apps={ctx.apps.map((a) => ({
            id: a.id,
            name: a.name,
            starred: ctx.starred.has(a.id),
            mark: ctx.marker.ofApp(a),
            ...(all && area.projects.length > 1
              ? { group: ctx.marker.project(a.projectId)?.name ?? "" }
              : {}),
          }))}
          ranges={{
            options: LOG_RANGES,
            fallback: LOG_DEFAULT_RANGE,
            current: ctx.window ? null : ctx.range,
          }}
          // An open view is folded away with Views: its name says it.
          behind={views.filter((v) => v.shown).map((v) => `View: ${v.name}`)}
        />
        <form action={path} role="search" className="contents">
          {Object.entries(params)
            .filter(([k]) => k !== "q")
            .map(([k, v]) => (
              <input key={k} type="hidden" name={k} value={v} />
            ))}
          <label className="sr-only" htmlFor="logs-q">
            Search logs
          </label>
          <input
            id="logs-q"
            name="q"
            type="search"
            defaultValue={q}
            maxLength={QUERY_MAX}
            spellCheck={false}
            autoComplete="off"
            aria-invalid={searchError ? true : undefined}
            aria-describedby={searchError ? "logs-q-error" : undefined}
            placeholder="Words or filters, like service:api level:>=warn"
            className="field h-8 min-w-[12rem] flex-1 basis-60 font-mono text-[13.5px]"
          />
          <button type="submit" className="btn-secondary btn-sm shrink-0">
            Search
          </button>
        </form>
        <Folded last>
          <SavedViews
            area="logs"
            path={path}
            views={views}
            query={q}
            filters={JSON.stringify(filters)}
            nameMax={VIEW_NAME_MAX}
          />
        </Folded>
      </div>
      {searchError && (
        <p
          id="logs-q-error"
          role="alert"
          className="text-fail mt-1.5 text-[13.5px]"
        >
          {searchError}
        </p>
      )}
      {ctx.window && out && (
        <p className="text-muted mt-4 flex flex-wrap items-center gap-x-3 gap-y-1 text-[13.5px]">
          <span className="text-ink">
            <LocalWindow from={ctx.window.from} to={ctx.window.to} now={now} />
          </span>
          <Link
            href={areaHref(path, params, {
              from: String(out.from),
              to: String(out.to),
            })}
            className="link"
          >
            Zoom out
          </Link>
          <Link
            href={areaHref(path, params, { range: ctx.range })}
            className="link"
          >
            Back to {ctx.range}
          </Link>
        </p>
      )}
      {ctx.apps.length === 0 ? (
        <EmptyState
          className="mt-8"
          action={
            canManage(team) ? (
              <Link
                href={
                  area.project
                    ? `/app/apps/new?project=${encodeURIComponent(area.project.id)}`
                    : "/app/apps/new"
                }
                className="btn-secondary btn-sm"
              >
                New app
              </Link>
            ) : undefined
          }
        >
          No apps yet.
        </EmptyState>
      ) : apps.length === 0 ? (
        <p className="text-muted mt-6 text-[14.5px]">No apps picked.</p>
      ) : searchError ? null : failed ? (
        <p className="text-muted mt-6 text-[14.5px]">{failed.message}</p>
      ) : neverSent ? (
        <SheetSection title="No logs yet" className="mt-6">
          <ul className="sheet-list">
            {waiting.slice(0, 8).map((a) => (
              <li
                key={a.id}
                className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-[14.5px] lg:px-5"
              >
                <AppTag
                  mark={ctx.marker.ofApp(a)}
                  name={a.name}
                  className="font-medium"
                />
                <Link href={`/app/apps/${a.id}/logs`} className="link">
                  Send logs
                </Link>
              </li>
            ))}
          </ul>
        </SheetSection>
      ) : (
        <>
          {volume?.ok && (
            <div className="sheet mt-5 p-4">
              <LogVolumeChart
                volume={volume.value}
                path={path}
                params={params}
                now={now}
                height={140}
                searched={searched}
                // The scope's deploys in the time shown, as every chart marks them.
                markers={deployMarkers(
                  db,
                  team.id,
                  area.project?.id ?? null,
                  win.from,
                  win.to,
                )}
              />
            </div>
          )}
          <div className="mt-6 flex flex-wrap items-center gap-3">
            <SegmentedLinks
              label="Show"
              segments={(["lines", "patterns"] as const).map((t) => ({
                href: tabHref(t),
                label: t === "lines" ? "Lines" : "Patterns",
                current: t === tab,
              }))}
            />
            {tab === "lines" && (
              <span className="text-muted text-[13.5px]">Newest first</span>
            )}
          </div>
          <div className="mt-4 lg:grid lg:grid-cols-[16rem_minmax(0,1fr)] lg:gap-6">
            <FacetsDrawer>
              {facets?.ok ? (
                <LogFacetList
                  facets={facets.value}
                  q={q}
                  path={path}
                  params={params}
                  owners={owners}
                  ownedBy={all ? "Project" : "App"}
                />
              ) : (
                <p className="text-muted text-[13px]">
                  {facets?.message ?? ""}
                </p>
              )}
            </FacetsDrawer>
            <div className="mt-3 min-w-0 lg:mt-0">
              {tab === "patterns"
                ? patterns?.ok && (
                    <LogPatternList
                      patterns={patterns.value.patterns}
                      q={q}
                      path={path}
                      params={params}
                      now={now}
                    />
                  )
                : found?.ok && (
                    <LogList
                      key={[
                        q,
                        apps.map((a) => a.id).join(","),
                        ctx.env ?? "",
                        ctx.window
                          ? `${ctx.window.from}-${ctx.window.to}`
                          : ctx.range,
                      ].join("|")}
                      initial={found.value.logs}
                      more={found.value.cursor !== null}
                      scope={{
                        apps: apps.map((a) => a.id).join(","),
                        env: ctx.env ?? "",
                        q,
                        from: win.from,
                        to: win.to,
                      }}
                      tailAfter={tail?.ok ? tail.value.after : null}
                      now={now}
                      appNames={appNames}
                      appMarks={appMarks}
                      projectNames={projectNames}
                      path={path}
                      appPaths={appPaths}
                      empty={empty}
                    />
                  )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
