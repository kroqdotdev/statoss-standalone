import { requireTeam } from "@/lib/session";
import { ErrorsOff, errorsOff } from "@/components/app/ErrorsOff";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { and, inArray } from "drizzle-orm";
import { AreaFilters } from "@/components/app/AreaFilters";
import { EmptyState } from "@/components/app/EmptyState";
import { FILTER_ROW, Folded } from "@/components/app/FilterFold";
import { SavedViews } from "@/components/app/SavedViews";
import { ExploreActions } from "@/components/app/ExploreActions";
import { EventRows, type EventRow } from "@/components/app/ExploreRows";
import { NoEventsYet } from "@/components/app/NoEventsYet";
import { VolumeChart } from "@/components/app/charts/VolumeChart";
import { LocalWindow } from "@/components/LocalTime";
import { getDrizzle } from "@/db";
import { issueHash } from "@/db/schema";
import { deployMarkers } from "@/lib/app-dashboard";
import { colorValue } from "@/lib/app-schema";
import type { FieldFilter } from "@/lib/schema-sql";
import { clickhouse } from "@/lib/clickhouse";
import {
  DASHBOARD_NAME_MAX,
  WIDGET_TITLE_MAX,
  teamDashboards,
} from "@/lib/dashboards";
import {
  EXPLORE_SEARCH_MAX,
  fieldFilter,
  perApp,
  readExploreSearch,
} from "@/lib/explore-search";
import {
  EXPLORE_WINDOW_MAX_MS,
  eventPage,
  levelVolume,
  readEventCursor,
  readExploreWindow,
  type EventPage,
  type PageWay,
} from "@/lib/explore-view";
import { rangeMs } from "@/lib/filters";
import { areaContext } from "@/lib/filters-server";
import {
  EXPLORE_LIMIT,
  exploreEvents,
  exploreVolume,
  type ExploreQuery,
  type ExploreRow,
} from "@/lib/issue-events";
import { teamLookups } from "@/lib/issues";
import { areaHref, zoomOut, type Params as Address } from "@/lib/logs-view";
import { rulesByNum } from "@/lib/schema-sync";
import { canManage } from "@/lib/teams";
import { VIEW_NAME_MAX, listViews, viewAddress } from "@/lib/saved-views";
import { areaPath, scopeOf, soleProjectPath } from "@/lib/scope";
import { isShown, viewsIn } from "@/lib/view-links";
import {
  volumeOf,
  volumeStep,
  type VolumeData,
  type VolumeSeries,
} from "@/lib/volume";
import type { WidgetQuery } from "@/lib/widgets";
import { IssuesHeader } from "../issues/header";

/**
 * Events: every event searched, as /app/explore shows them for every
 * project and /app/projects/<id>/explore for one, under the Issues header.
 * Every address it builds hangs off the scope's.
 */

const EVENTS = { one: "event", many: "events" };

type Params = Record<string, string | string[] | undefined>;

function one(v: string | string[] | undefined): string {
  return (Array.isArray(v) ? v[0] : v) ?? "";
}

/** One entry per shown value across the chosen apps' schemas. */
function options<T extends { key: string; label: string }>(lists: T[][]): T[] {
  const out = new Map<string, T>();
  for (const list of lists)
    for (const x of list) if (!out.has(x.key)) out.set(x.key, x);
  return [...out.values()];
}

export async function ExploreScreen({
  params,
  projectId,
}: {
  /** The address's search. */
  params: Params;
  /** The project in the address; left out for every project. */
  projectId?: string;
}) {
  const { session, team } = await requireTeam();
  const db = getDrizzle();
  const scope = scopeOf(db, team.id, projectId);
  if (!scope) notFound();
  // A team with one project has no list of all of them: it opens there.
  const sole = soleProjectPath(scope, "explore", params);
  if (sole) redirect(sole);
  if (errorsOff())
    return (
      <div data-page="wide">
        <IssuesHeader scope={scope} apps={one(params.apps)} />
        <ErrorsOff className="mt-8" />
      </div>
    );
  const path = areaPath(scope, "explore");
  // A saved view opens as the address it keeps.
  const viewId = one(params.view);
  if (viewId) {
    const to = viewAddress(db, team.id, "explore", viewId);
    if (to) redirect(to);
  }
  const context = await areaContext(team.id, session.user.id, params, scope);
  const chosen = context.apps.filter((a) => context.chosen.includes(a.id));
  // No error has come in from any app, or from the ones chosen.
  if (
    !context.apps.some((a) => a.firstEventAt !== null) ||
    (chosen.length > 0 && chosen.every((a) => a.firstEventAt === null))
  )
    return (
      <div data-page="wide">
        <IssuesHeader scope={scope} apps={one(params.apps)} />
        <div className={FILTER_ROW}>
          <AreaFilters context={context} behind={[]} />
        </div>
        <NoEventsYet
          marker={context.marker}
          manager={canManage(team)}
          apps={chosen.length > 0 ? chosen : context.apps}
          what="Every event can be searched here"
          projectId={scope.project?.id}
        />
      </div>
    );
  const text = one(params.q).slice(0, EXPLORE_SEARCH_MAX);
  const byNum = new Map(chosen.map((a) => [a.num, a]));
  // Levels, categories and fields as each app's schema has them.
  const lookups = teamLookups(
    db,
    team.id,
    chosen.map((a) => a.id),
  );
  const all = [...lookups.values()];
  const levelOptions = options(
    all.map((l) => l.schema.levels.filter((x) => x.mergedInto === null)),
  ).sort((a, b) => b.severity - a.severity);
  const categoryOptions = options(
    all.map((l) =>
      l.schema.categories.filter((x) => x.mergedInto === null && !x.hidden),
    ),
  );
  const fieldOptions = options(
    all.map((l) =>
      l.schema.fields.filter((x) => x.mergedInto === null && x.filterable),
    ),
  );
  const level = levelOptions.some((l) => l.key === one(params.level))
    ? one(params.level)
    : "";
  const category = categoryOptions.some((c) => c.key === one(params.category))
    ? one(params.category)
    : "";
  const field = fieldOptions.some((f) => f.key === one(params.field))
    ? one(params.field)
    : "";
  const fieldValue = field ? one(params.value).slice(0, 200) : "";
  const lookupByNum = new Map(
    chosen.flatMap((a) => {
      const l = lookups.get(a.id);
      return l ? [[a.num, l] as const] : [];
    }),
  );
  const read = readExploreSearch(text, lookupByNum);
  const searchError = read.ok ? null : read.error;
  const asked = read.ok
    ? read
    : {
        levels: [] as string[],
        categories: [] as string[],
        fields: [] as FieldFilter[],
        clauses: [],
        written: [] as string[],
      };
  if (level) asked.levels.push(level);
  if (category) asked.categories.push(category);
  const picked =
    field && fieldValue ? fieldFilter(field, fieldValue, lookupByNum) : null;
  if (picked) asked.fields.push(picked);
  // The search as a widget's query, by level, and as a new alert rule's
  // values for one app, read through that app's schema on the rule page.
  // The widget reads the search box as Explore does. Inside a project it
  // names the apps shown, since none named means every app of the team.
  const widget: WidgetQuery = {
    apps:
      Array.isArray(context.filter.apps) || scope.project
        ? chosen.map((a) => a.id)
        : [],
    measure: "events",
    groupBy: "level",
    field: null,
    levels: level ? [level] : [],
    categories: category ? [category] : [],
    fields: picked ? [{ key: picked.rawKey, value: picked.value }] : [],
    text: "",
    search: searchError ? "" : text,
  };
  const named = [
    ...asked.levels.map(
      (n) => levelOptions.find((l) => l.key === n)?.label ?? n,
    ),
    ...asked.categories.map(
      (n) => categoryOptions.find((c) => c.key === n)?.label ?? n,
    ),
    ...asked.fields.map((f) => `${f.rawKey}=${f.value}`),
    ...asked.written,
  ];
  const widgetTitle = (
    named.length > 0 ? `Events: ${named.join(", ")}` : "Events by level"
  ).slice(0, WIDGET_TITLE_MAX);
  const ruleSearch = new URLSearchParams();
  if (context.filter.env) ruleSearch.set("environment", context.filter.env);
  for (const f of asked.fields)
    ruleSearch.append("tag", `${f.rawKey}=${f.value}`);
  for (const l of asked.levels) ruleSearch.append("level", l);
  for (const c of asked.categories) ruleSearch.append("category", c);
  const ruleQuery = ruleSearch.toString();
  // A window dragged on the chart, else the range back from now.
  const win = readExploreWindow(one(params.from), one(params.to));
  // The page as a view keeps it: a window of its own is not kept.
  const viewFilters = {
    apps: context.filter.apps,
    environment: context.filter.env,
    ...(win ? {} : { range: context.filter.range }),
    ...(level ? { level } : {}),
    ...(category ? { category } : {}),
    ...(field ? { field } : {}),
    ...(field && fieldValue ? { value: fieldValue } : {}),
    ...(scope.project ? { project: scope.project.id } : {}),
  };
  const views = viewsIn(
    listViews(db, team.id, "explore"),
    scope.project?.id ?? null,
    (id) => context.marker.project(id) !== undefined,
    scope.projects.length === 1,
  ).map((v) => ({
    id: v.id,
    name: v.name,
    shown: isShown(v, { area: "explore", query: text, filters: viewFilters }),
  }));
  // eslint-disable-next-line react-hooks/purity
  const now = Date.now();
  const from = win?.from ?? now - rangeMs(context.filter.range);
  const to = win?.to ?? now;
  // The page's address as its links keep it, less the page it is on.
  const unpaged: Address = {};
  for (const [k, v] of Object.entries(params))
    if (!["view", "before", "after"].includes(k) && one(v) !== "")
      unpaged[k] = one(v);
  // Further back with before, further forward with after.
  const beforeText = one(params.before);
  const afterText = one(params.after);
  const way: PageWay = beforeText ? "older" : afterText ? "newer" : "first";
  const edge =
    way === "first" ? null : readEventCursor(beforeText || afterText);
  const badCursor = way !== "first" && edge === null;
  const pageWay: PageWay = badCursor ? "first" : way;
  const search: ExploreQuery = {
    appNums: chosen.map((a) => a.num),
    env: context.filter.env,
    levels: perApp(asked.levels, lookupByNum, (l, n) => l.levelKeys(n)),
    categories: perApp(asked.categories, lookupByNum, (l, n) =>
      l.categoryKeys(n),
    ),
    fields: asked.fields,
    rules: rulesByNum(
      db,
      chosen.map((a) => a.num),
    ),
    text: "",
    search: asked.clauses,
    from,
    to,
  };
  const lookupOf = (num: number) => {
    const a = byNum.get(num);
    return a ? lookups.get(a.id) : undefined;
  };
  const ch = clickhouse();
  const step = volumeStep(to - from);
  // One page and the search's counts over the whole range, read together.
  const [listed, counted] =
    ch && !searchError
      ? await Promise.allSettled([
          exploreEvents(ch, {
            ...search,
            ...(edge && pageWay === "older" ? { before: edge } : {}),
            ...(edge && pageWay === "newer" ? { after: edge } : {}),
            limit: EXPLORE_LIMIT + 1,
          }),
          exploreVolume(ch, search, step * 1000),
        ])
      : [null, null];
  const failed = listed?.status !== "fulfilled";
  if (listed?.status === "rejected")
    console.error("[explore] events not read", listed.reason);
  if (counted?.status === "rejected")
    console.error("[explore] volume not read", counted.reason);
  const page: EventPage<ExploreRow> = eventPage(
    listed?.status === "fulfilled" ? listed.value : [],
    EXPLORE_LIMIT,
    pageWay,
  );
  const rows = page.rows;
  let volume: { data: VolumeData; series: VolumeSeries[] } | null = null;
  if (counted?.status === "fulfilled") {
    const shown = levelVolume(counted.value, (num, raw) => {
      const l = lookupOf(num)?.level(raw);
      return l
        ? {
            key: l.key,
            label: l.label,
            color: colorValue(l.color),
            like: l.like,
            severity: l.severity,
          }
        : {
            key: raw,
            label: raw,
            color: "var(--fail)",
            like: "error",
            severity: 0,
          };
    });
    volume = {
      data: volumeOf(shown.counts, from, to, step),
      series: shown.series,
    };
  }
  const pageHref = (change: Record<string, string | null>) =>
    areaHref(path, unpaged, change);
  const out = win ? zoomOut(win, now, EXPLORE_WINDOW_MAX_MS) : null;
  const searched = Boolean(text || level || category || field);
  // What "Filters" says of the level, the category and the field picked.
  const behind = [
    levelOptions.find((l) => l.key === level)?.label,
    categoryOptions.find((c) => c.key === category)?.label,
    picked ? `${picked.rawKey}=${picked.value}` : undefined,
  ].filter((x): x is string => x !== undefined);
  // Each event opens on its issue's page.
  const issueOf = new Map<string, string>();
  const appIds = [...new Set(rows.map((r) => byNum.get(r.appNum)?.id))].filter(
    (x): x is string => x !== undefined,
  );
  if (appIds.length > 0)
    for (const h of db
      .select()
      .from(issueHash)
      .where(
        and(
          inArray(issueHash.appId, appIds),
          inArray(
            issueHash.groupHash,
            rows.map((r) => r.hash),
          ),
        ),
      )
      .all())
      issueOf.set(`${h.appId}:${h.groupHash}`, h.issueId);
  // Newest first: Older goes further back, Newer comes back toward now.
  const pager =
    pageWay !== "first" || page.older || page.newer ? (
      <nav
        aria-label="Pages"
        className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-[13.5px]"
      >
        {pageWay !== "first" && (
          <Link href={pageHref({})} className="link">
            Newest
          </Link>
        )}
        {page.newer && (
          <Link
            href={pageHref({ after: page.newer })}
            rel="prev"
            className="link"
          >
            Newer
          </Link>
        )}
        {page.older && (
          <Link
            href={pageHref({ before: page.older })}
            rel="next"
            className="link"
          >
            Older
          </Link>
        )}
      </nav>
    ) : null;
  return (
    // The wide frame: a row is read across, title to time.
    <div data-page="wide">
      <IssuesHeader scope={scope} apps={one(params.apps)} />
      {/* On a phone the apps, the search and "Filters" stay; the
          environment, the range, the level, the category, the field and
          Views are behind it. */}
      <div className={FILTER_ROW}>
        <AreaFilters
          context={context}
          windowed={win !== null}
          behind={[
            // An open view is folded away with Views: its name says it.
            ...views.filter((v) => v.shown).map((v) => `View: ${v.name}`),
            ...behind,
          ]}
        />
        <form action={path} role="search" className="contents">
          {/* A new search starts from the newest page. */}
          {Object.entries(params)
            .filter(
              ([k]) =>
                ![
                  "q",
                  "level",
                  "category",
                  "field",
                  "value",
                  "before",
                  "after",
                ].includes(k),
            )
            .map(([k, v]) => (
              <input key={k} type="hidden" name={k} value={one(v)} />
            ))}
          <label className="sr-only" htmlFor="explore-q">
            Search events
          </label>
          <input
            id="explore-q"
            name="q"
            type="search"
            defaultValue={text}
            maxLength={EXPLORE_SEARCH_MAX}
            aria-invalid={searchError ? true : undefined}
            aria-describedby={searchError ? "explore-q-error" : undefined}
            placeholder="Words or filters, like level:error browser:Firefox"
            className="field h-8 min-w-[12rem] flex-1 basis-60 text-[14px]"
          />
          <Folded>
            <label className="sr-only" htmlFor="explore-level">
              Level
            </label>
            <select
              id="explore-level"
              name="level"
              defaultValue={level}
              className="field h-8 w-auto py-0 text-[14px]"
            >
              <option value="">Any level</option>
              {levelOptions.map((l) => (
                <option key={l.key} value={l.key}>
                  {l.label}
                </option>
              ))}
            </select>
            {categoryOptions.length > 0 && (
              <>
                <label className="sr-only" htmlFor="explore-category">
                  Category
                </label>
                <select
                  id="explore-category"
                  name="category"
                  defaultValue={category}
                  className="field h-8 w-auto py-0 text-[14px]"
                >
                  <option value="">Any category</option>
                  {categoryOptions.map((c) => (
                    <option key={c.key} value={c.key}>
                      {c.label}
                    </option>
                  ))}
                </select>
              </>
            )}
            {fieldOptions.length > 0 && (
              <span className="flex items-center gap-1">
                <label className="sr-only" htmlFor="explore-field">
                  Field
                </label>
                <select
                  id="explore-field"
                  name="field"
                  defaultValue={field}
                  className="field h-8 w-auto py-0 text-[14px]"
                >
                  <option value="">Any field</option>
                  {fieldOptions.map((f) => (
                    <option key={f.key} value={f.key}>
                      {f.label}
                    </option>
                  ))}
                </select>
                <label className="sr-only" htmlFor="explore-value">
                  Value
                </label>
                <input
                  id="explore-value"
                  name="value"
                  defaultValue={fieldValue}
                  placeholder="is"
                  className="field h-8 w-32 text-[14px]"
                />
              </span>
            )}
          </Folded>
          <button type="submit" className="btn-secondary btn-sm">
            Search
          </button>
        </form>
        <Folded last>
          <SavedViews
            area="explore"
            path={path}
            views={views}
            query={text}
            filters={JSON.stringify(viewFilters)}
            nameMax={VIEW_NAME_MAX}
          />
        </Folded>
        {/* On a phone, after the search: what is done with what it found. */}
        <span className="flex flex-wrap items-center gap-2 max-sm:order-2 sm:ml-auto">
          <ExploreActions
            query={JSON.stringify(widget)}
            title={widgetTitle}
            dashboards={teamDashboards(db, team.id).map((d) => ({
              id: d.id,
              name: d.name,
            }))}
            nameMax={DASHBOARD_NAME_MAX}
            titleMax={WIDGET_TITLE_MAX}
            alert={
              canManage(team) && chosen.length > 0
                ? {
                    apps: chosen.map((a) => ({ id: a.id, name: a.name })),
                    search: ruleQuery ? `?${ruleQuery}` : "",
                  }
                : null
            }
          />
        </span>
      </div>
      {searchError && (
        <p
          id="explore-q-error"
          role="alert"
          className="text-fail mt-1.5 text-[13.5px]"
        >
          {searchError}
        </p>
      )}
      {win && out && (
        <p className="text-muted mt-4 flex flex-wrap items-center gap-x-3 gap-y-1 text-[13.5px]">
          <span className="text-ink">
            <LocalWindow from={win.from} to={win.to} now={now} />
          </span>
          <Link
            href={areaHref(path, unpaged, {
              from: String(out.from),
              to: String(out.to),
            })}
            className="link"
          >
            Zoom out
          </Link>
          <Link
            href={areaHref(path, unpaged, {
              range: context.filter.range,
            })}
            className="link"
          >
            Back to {context.filter.range}
          </Link>
        </p>
      )}
      {volume && volume.data.total > 0 && (
        <div className="sheet mt-5 p-4">
          <VolumeChart
            volume={volume.data}
            series={volume.series}
            path={path}
            params={unpaged}
            now={now}
            noun={EVENTS}
            height={200}
            searched={searched}
            // The scope's deploys in the time shown, as every chart marks them.
            markers={deployMarkers(
              db,
              team.id,
              scope.project?.id ?? null,
              from,
              to,
            )}
          />
        </div>
      )}
      {badCursor && (
        <p role="alert" className="text-fail mt-4 text-[13.5px]">
          That page link does not read.
        </p>
      )}
      {searchError ? null : failed ? (
        <p className="text-muted mt-6 text-[14.5px]">
          Events are not available right now.
        </p>
      ) : rows.length === 0 ? (
        <>
          <EmptyState
            className="mt-4"
            action={
              pageWay === "first" && searched ? (
                <Link
                  href={pageHref({
                    q: null,
                    level: null,
                    category: null,
                    field: null,
                    value: null,
                  })}
                  className="btn-secondary btn-sm"
                >
                  Clear the search
                </Link>
              ) : undefined
            }
          >
            {pageWay === "older"
              ? "No older events."
              : pageWay === "newer"
                ? "No newer events."
                : searched
                  ? "No events match."
                  : "No events in this time."}
          </EmptyState>
          {pager}
        </>
      ) : (
        <div className="mt-4">
          <EventRows
            now={now}
            rows={rows.map((r): EventRow => {
              const a = byNum.get(r.appNum);
              const l = lookupOf(r.appNum);
              const shown = l?.level(r.level);
              const cat = l?.category(r.category) ?? null;
              // With every project a row says its project, then its app.
              const project = scope.project
                ? undefined
                : context.marker.project(a?.projectId);
              return {
                id: r.id,
                at: r.at,
                title: r.title,
                culprit: r.culprit,
                owner: a
                  ? {
                      mark: project
                        ? context.marker.ofProject(project)
                        : context.marker.ofApp(a),
                      app: a.name,
                      project: project?.name ?? null,
                    }
                  : null,
                level: {
                  like: shown?.like ?? "error",
                  color: shown ? colorValue(shown.color) : "var(--fail)",
                  label: shown?.label ?? r.level,
                },
                category: cat
                  ? { label: cat.label, color: colorValue(cat.color) }
                  : null,
                environment: r.environment,
                release: r.release,
                issueId: (a && issueOf.get(`${a.id}:${r.hash}`)) ?? null,
              };
            })}
          />
          {pager}
        </div>
      )}
    </div>
  );
}
