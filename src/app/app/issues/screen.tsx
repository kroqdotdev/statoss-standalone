import { requireTeam } from "@/lib/session";
import { ErrorsOff, errorsOff } from "@/components/app/ErrorsOff";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { AreaFilters } from "@/components/app/AreaFilters";
import { FILTER_ROW, Folded } from "@/components/app/FilterFold";
import { SavedViews } from "@/components/app/SavedViews";
import { SegmentedLinks } from "@/components/app/SegmentedLinks";
import { NoEventsYet } from "@/components/app/NoEventsYet";
import { IssueList, type ListRow } from "@/components/app/issues/IssueList";
import { colorValue } from "@/lib/app-schema";
import { getDrizzle } from "@/db";
import { clickhouse } from "@/lib/clickhouse";
import { rangeMs } from "@/lib/filters";
import { areaContext } from "@/lib/filters-server";
import {
  ISSUE_SORTS,
  ISSUE_TABS,
  listIssues,
  PAGE_SIZE,
  SORT_LABELS,
  sortOf,
  TAB_LABELS,
  tabOf,
} from "@/lib/issues";
import { VIEW_NAME_MAX, listViews, viewAddress } from "@/lib/saved-views";
import { areaPath, projectPath, scopeOf, soleProjectPath } from "@/lib/scope";
import { canManage, teamMembers } from "@/lib/teams";
import { isShown, viewsIn } from "@/lib/view-links";
import { IssuesHeader } from "./header";

/**
 * The issue list, as /app/issues shows it for every project and
 * /app/projects/<id>/issues for one. Every address it builds hangs off
 * the scope's: tabs, sorting, paging and the search stay where they are.
 */

type Params = Record<string, string | string[] | undefined>;

function one(v: string | string[] | undefined): string {
  return (Array.isArray(v) ? v[0] : v) ?? "";
}

/** An address with this page's parameters, some changed, the rest kept. */
function hrefWith(
  path: string,
  params: Params,
  change: Record<string, string | null>,
) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    const value = one(v);
    if (value !== "") q.set(k, value);
  }
  for (const [k, v] of Object.entries(change)) {
    if (v === null || v === "") q.delete(k);
    else q.set(k, v);
  }
  const s = q.toString();
  return `${path}${s ? `?${s}` : ""}`;
}

export async function IssuesScreen({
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
  const sole = soleProjectPath(scope, "issues", params);
  if (sole) redirect(sole);
  if (errorsOff())
    return (
      <div data-page="wide">
        <IssuesHeader scope={scope} apps={one(params.apps)} />
        <ErrorsOff className="mt-8" />
      </div>
    );
  const path = areaPath(scope, "issues");
  // A saved view opens as the address it keeps.
  const viewId = one(params.view);
  if (viewId) {
    const to = viewAddress(db, team.id, "issues", viewId);
    if (to) redirect(to);
  }
  const context = await areaContext(team.id, session.user.id, params, scope);
  // No error has come in from any app, or from the ones chosen.
  const chosenApps = context.apps.filter((a) => context.chosen.includes(a.id));
  if (
    !context.apps.some((a) => a.firstEventAt !== null) ||
    (chosenApps.length > 0 && chosenApps.every((a) => a.firstEventAt === null))
  )
    // Laid out as the list below is, so the filter bar keeps its place and
    // an open app picker stays open when the pick empties the list.
    return (
      <div data-page="wide">
        <IssuesHeader scope={scope} apps={one(params.apps)} />

        <div className={`mt-4 ${FILTER_ROW}`}>
          <AreaFilters context={context} behind={[]} />
        </div>
        <NoEventsYet
          marker={context.marker}
          manager={canManage(team)}
          apps={chosenApps.length > 0 ? chosenApps : context.apps}
          what="Issues are listed here"
          projectId={scope.project?.id}
        />
      </div>
    );
  const tab = tabOf(one(params.tab));
  const sort = sortOf(one(params.sort));
  const search = one(params.q).slice(0, 500);
  const page = Math.min(
    100,
    Math.max(0, Math.floor(Number(one(params.page))) || 0),
  );
  // eslint-disable-next-line react-hooks/purity
  const now = Date.now();
  const list = await listIssues(db, clickhouse(), {
    teamId: team.id,
    userId: session.user.id,
    appIds: context.chosen,
    env: context.filter.env,
    rangeMs: rangeMs(context.filter.range),
    tab,
    sort,
    search,
    page,
    now,
  });
  const rows: ListRow[] = list.rows.map((r) => {
    // With every project a row says its project, and its tag opens this
    // list inside it: the same tab, sort and search, less the pick of apps.
    const project = scope.project
      ? undefined
      : context.marker.project(r.app.projectId);
    return {
      id: r.issue.id,
      shortId: r.shortId,
      appName: r.app.name,
      mark: project
        ? context.marker.ofProject(project)
        : context.marker.ofApp(r.app),
      projectName: project?.name ?? null,
      ownerHref: project
        ? hrefWith(projectPath(project.id, "issues"), params, {
            apps: null,
            page: null,
            view: null,
          })
        : hrefWith(path, params, { apps: r.app.id, page: null }),
      title: r.issue.title,
      culprit: r.issue.culprit,
      level: {
        label: r.level.label,
        color: colorValue(r.level.color),
        like: r.level.like,
      },
      category: r.category
        ? { label: r.category.label, color: colorValue(r.category.color) }
        : null,
      status: r.issue.status,
      substatus: r.issue.substatus,
      priority: r.issue.priority,
      unread: r.unread,
      firstSeen: r.issue.firstSeen,
      lastSeen: r.issue.lastSeen,
      events: r.stats?.events ?? null,
      users: r.stats?.users ?? null,
      spark: r.stats?.spark ?? null,
      assignee: r.assignee?.name ?? null,
    };
  });
  const members = teamMembers(db, team.id).map((m) => ({
    id: m.userId,
    name: m.name || m.email,
  }));
  const pages = Math.ceil(list.total / PAGE_SIZE);
  const viewFilters = {
    apps: context.filter.apps,
    environment: context.filter.env,
    range: context.filter.range,
    tab,
    sort,
    ...(scope.project ? { project: scope.project.id } : {}),
  };
  const views = viewsIn(
    listViews(db, team.id, "issues"),
    scope.project?.id ?? null,
    (id) => context.marker.project(id) !== undefined,
    scope.projects.length === 1,
  ).map((v) => ({
    id: v.id,
    name: v.name,
    shown: isShown(v, {
      area: "issues",
      query: search,
      filters: viewFilters,
    }),
  }));
  const first = page * PAGE_SIZE + 1;
  const last = Math.min(list.total, (page + 1) * PAGE_SIZE);
  return (
    // The wide frame: a row is read across, title to counts.
    <div data-page="wide">
      <IssuesHeader
        scope={scope}
        count={tab === "unresolved" ? list.total : undefined}
        apps={one(params.apps)}
      />
      <SegmentedLinks
        label="Issue status"
        segments={ISSUE_TABS.map((t) => ({
          href: hrefWith(path, params, {
            tab: t === "unresolved" ? null : t,
            page: null,
          }),
          label: TAB_LABELS[t],
          // The list's own count; the others are not asked for.
          ...(t === tab ? { count: list.total } : {}),
          current: t === tab,
        }))}
      />
      {/* On a phone the apps, the search and "Filters" stay; the
          environment, the range, the sort and Views are behind it. */}
      <div className={`mt-4 ${FILTER_ROW}`}>
        <AreaFilters
          context={context}
          behind={[
            // An open view is folded away with Views: its name says it.
            ...views.filter((v) => v.shown).map((v) => `View: ${v.name}`),
            ...(sort === "last" ? [] : [SORT_LABELS[sort]]),
          ]}
        />
        <form action={path} className="contents" role="search">
          {Object.entries(params)
            .filter(([k]) => !["q", "sort", "page"].includes(k))
            .map(([k, v]) => (
              <input key={k} type="hidden" name={k} value={one(v)} />
            ))}
          <label className="sr-only" htmlFor="issue-search">
            Search issues
          </label>
          <input
            id="issue-search"
            name="q"
            type="search"
            defaultValue={search}
            maxLength={500}
            aria-invalid={list.searchError ? true : undefined}
            aria-describedby={
              list.searchError ? "issue-search-error" : undefined
            }
            placeholder="Words or filters, like level:error is:unread"
            className="field h-8 min-w-[12rem] flex-1 basis-60 text-[14px]"
          />
          <Folded>
            <label className="sr-only" htmlFor="issue-sort">
              Sort by
            </label>
            <select
              id="issue-sort"
              name="sort"
              defaultValue={sort}
              className="field h-8 w-auto py-0 text-[14px]"
            >
              {ISSUE_SORTS.map((s) => (
                <option key={s} value={s}>
                  {SORT_LABELS[s]}
                </option>
              ))}
            </select>
          </Folded>
          <button type="submit" className="btn-secondary btn-sm">
            Search
          </button>
        </form>
        <Folded last>
          <SavedViews
            area="issues"
            path={path}
            views={views}
            query={search}
            filters={JSON.stringify(viewFilters)}
            nameMax={VIEW_NAME_MAX}
          />
        </Folded>
      </div>
      {list.searchError && (
        <p
          id="issue-search-error"
          role="alert"
          className="text-fail mt-1.5 text-[13.5px]"
        >
          {list.searchError}
        </p>
      )}
      {list.statsError && (
        <p className="text-muted mt-3 text-[13px]">
          Counts are not available right now.
        </p>
      )}
      {!list.searchError && (
        <div className="mt-4">
          <IssueList
            rows={rows}
            now={now}
            members={members}
            me={session.user.id}
            searched={search !== ""}
            clearHref={hrefWith(path, params, { q: null, page: null })}
          />
        </div>
      )}
      {pages > 1 && (
        <nav
          aria-label="Pages"
          className="text-muted mt-4 flex items-center justify-between text-[14px]"
        >
          <span className="tabular-nums">
            {first} to {last} of {list.total.toLocaleString("en")}
          </span>
          <span className="flex gap-1.5">
            {page > 0 ? (
              <Link
                href={hrefWith(path, params, {
                  page: page === 1 ? null : String(page - 1),
                })}
                className="btn-secondary btn-sm"
              >
                Previous
              </Link>
            ) : (
              <span />
            )}
            {page + 1 < pages && (
              <Link
                href={hrefWith(path, params, { page: String(page + 1) })}
                className="btn-secondary btn-sm"
              >
                Next
              </Link>
            )}
          </span>
        </nav>
      )}
    </div>
  );
}
