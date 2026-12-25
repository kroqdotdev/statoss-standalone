import { requireTeam } from "@/lib/session";
import { ErrorsOff, errorsOff } from "@/components/app/ErrorsOff";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { AreaFilters } from "@/components/app/AreaFilters";
import { EmptyState } from "@/components/app/EmptyState";
import {
  ContextRow,
  RowMenuButton,
  type MenuItem,
} from "@/components/app/Menu";
import { LocalTime } from "@/components/LocalTime";
import { AppTag, ScopeTag } from "@/components/app/AppMark";
import { getDrizzle } from "@/db";
import type { PageDeploy } from "@/lib/deploys";
import { areaContext } from "@/lib/filters-server";
import { deployList, deployVersions } from "@/lib/releases";
import { scopeOf, soleProjectPath } from "@/lib/scope";
import { IssuesHeader } from "../issues/header";

/**
 * Releases, a row a deploy, newest first: the releases a project's apps
 * reported within ten minutes of each other are one row, with each app's
 * version and what they brought together, and with the deploy markers its
 * status pages got for it. A marker that belongs to no release is a row
 * of its own. /app/releases shows every project's, where a row also says
 * its project; /app/projects/<id>/releases shows one's. The table is on a
 * sheet and scrolls sideways within it on a narrow screen, so a row of
 * markers alone still reads across.
 */

type Params = Record<string, string | string[] | undefined>;

/**
 * The sheet's table, for rows that are a tbody each (a deploy's apps are
 * its rows): the hairline is over a deploy, not under each of its rows,
 * and the corners are the sheet's, which clips here, not a cell's.
 */
const TABLE =
  "sheet-table text-[14px] [&>tbody+tbody>tr:first-child>td]:border-rule [&>tbody+tbody>tr:first-child>td]:border-t [&>tbody>tr>td]:!rounded-none [&>tbody>tr>td]:!border-b-0 [&>thead>tr>th]:!rounded-none";
const TD_NUM = "font-display text-right text-[15px] font-medium tabular-nums";
/** The menu's cell: the button stands level with the row's first line. */
const TD_MENU = "!py-2 !pr-2 text-right lg:!pr-3";

/** A marker's version, opening its link when it has one. */
function MarkVersion({ mark }: { mark: PageDeploy }) {
  const look = "font-mono text-[13px] break-all";
  return mark.url ? (
    <a
      href={mark.url}
      target="_blank"
      rel="noreferrer"
      className={`link ${look}`}
    >
      {mark.version}
    </a>
  ) : (
    <span className={look}>{mark.version}</span>
  );
}

/**
 * A deploy's markers, newest first: when each was marked, which opens
 * the status page it is on, that page, and its note. Its version is said
 * here too unless the row's first column says it.
 */
function Marks({
  marks,
  versions,
  now,
}: {
  marks: PageDeploy[];
  versions: boolean;
  now: number;
}) {
  return (
    <ul className="max-w-[18rem] min-w-[9rem] space-y-2">
      {marks.map((m) => (
        <li key={m.id}>
          <Link href={`/app/${m.pageId}`} className="link">
            <LocalTime ts={m.ts} style="when" now={now} />
          </Link>
          <span className="text-muted block text-[13px] break-words">
            {m.pageName}
          </span>
          {versions && (
            <span className="block">
              <MarkVersion mark={m} />
            </span>
          )}
          {m.note && (
            <span className="text-muted block text-[13px] break-words">
              {m.note}
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}

export async function ReleasesScreen({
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
  const sole = soleProjectPath(scope, "releases", params);
  if (sole) redirect(sole);
  if (errorsOff())
    return (
      <div>
        <IssuesHeader
          scope={scope}
          apps={Array.isArray(params.apps) ? params.apps[0] : params.apps}
        />
        <ErrorsOff className="mt-8" />
      </div>
    );
  const context = await areaContext(team.id, session.user.id, params, scope);
  // With some apps picked, only the deploys that hold a release of theirs.
  const deploys = deployList(
    db,
    team.id,
    scope.project?.id ?? null,
    context.chosen,
    context.filter.apps === "all",
  );
  const appsById = new Map(context.apps.map((a) => [a.id, a]));
  /** With every project, each row says whose it is. */
  const all = scope.project === null;
  // eslint-disable-next-line react-hooks/purity
  const now = Date.now();
  return (
    <div>
      <IssuesHeader
        scope={scope}
        apps={Array.isArray(params.apps) ? params.apps[0] : params.apps}
      />
      <AreaFilters context={context} />
      {deploys.length === 0 ? (
        <EmptyState className="mt-6">
          No releases yet. One shows here once an event names it: set{" "}
          <code className="font-mono text-[13px]">release</code> in the
          SDK&apos;s init.
        </EmptyState>
      ) : (
        <div className="sheet relative mt-6 overflow-x-auto">
          <table
            className={`${TABLE} ${all ? "min-w-[48rem]" : "min-w-[40rem]"}`}
          >
            <thead>
              <tr>
                {all && <th>Project</th>}
                {/* A release's version, or a marker's where no release has it. */}
                <th>Version</th>
                <th>App</th>
                <th>First seen</th>
                <th className="!text-right">Events</th>
                <th className="!text-right">New</th>
                <th className="!text-right">Regressed</th>
                <th>Deploy marker</th>
                <th className="w-9">
                  <span className="sr-only">More</span>
                </th>
              </tr>
            </thead>
            {deploys.map((d) => {
              const rows = d.releases;
              const marks = d.markers;
              const project = context.marker.project(d.projectId);
              const versions = deployVersions(d);
              const label = `More for ${versions.join(", ")}`;
              const rowClass = "sheet-row align-top";
              const projectCell = project && (
                <ScopeTag
                  mark={context.marker.ofProject(project)}
                  project={project.name}
                  className="font-medium"
                />
              );
              // The status page of its newest marker.
              const marked = marks.length > 0 ? marks[0] : null;
              if (rows.length === 0) {
                if (!marked) return null;
                // Markers alone: what was marked, where, and nothing counted.
                const said = marks.filter(
                  (m, i) =>
                    marks.findIndex((x) => x.version === m.version) === i,
                );
                return (
                  <ContextRow
                    key={marked.id}
                    as="tbody"
                    items={[
                      {
                        label: "Deploy marker",
                        href: `/app/${marked.pageId}`,
                      },
                      ...(marked.url
                        ? [
                            {
                              label: "Marker's link",
                              href: marked.url,
                              external: true,
                            },
                          ]
                        : []),
                    ]}
                    label={label}
                    className={rowClass}
                  >
                    <tr>
                      {all && <td>{projectCell}</td>}
                      <td>
                        <ul className="space-y-1">
                          {said.map((m) => (
                            <li key={m.id}>
                              <MarkVersion mark={m} />
                            </li>
                          ))}
                        </ul>
                      </td>
                      <td />
                      <td />
                      <td />
                      <td />
                      <td />
                      <td>
                        <Marks
                          marks={marks}
                          versions={said.length > 1}
                          now={now}
                        />
                      </td>
                      <td className={TD_MENU}>
                        <RowMenuButton />
                      </td>
                    </tr>
                  </ContextRow>
                );
              }
              const first = rows[0];
              const span = rows.length;
              const seen = rows
                .map((r) => r.release.firstSeen)
                .filter((t): t is number => t !== null);
              const menu: MenuItem[] = [
                { label: "Open", href: `/app/releases/${first.release.id}` },
                ...(span === 1
                  ? [{ label: "The app", href: `/app/apps/${first.app.id}` }]
                  : []),
                ...(marked
                  ? [
                      {
                        label: "Deploy marker",
                        href: `/app/${marked.pageId}`,
                      },
                    ]
                  : []),
              ];
              return (
                <ContextRow
                  key={first.release.id}
                  as="tbody"
                  items={menu}
                  label={label}
                  className={rowClass}
                >
                  {rows.map((r, i) => {
                    const whole = appsById.get(r.app.id);
                    // Its apps sit close under each other, each with its own numbers.
                    const pad =
                      span === 1
                        ? ""
                        : i === 0
                          ? "!pb-1"
                          : i === span - 1
                            ? "!pt-1"
                            : "!py-1";
                    // A row under the first starts with its version and ends
                    // with its own numbers: the cells that span stand beside
                    // them, so neither end is at the sheet's edge.
                    const under = i > 0;
                    return (
                      <tr key={r.release.id}>
                        {all && i === 0 && (
                          <td rowSpan={span}>
                            {/* An app without a project stands alone. */}
                            {projectCell}
                          </td>
                        )}
                        <td className={`${pad} ${under && all ? "!pl-2" : ""}`}>
                          <Link
                            href={`/app/releases/${r.release.id}`}
                            className="link font-mono text-[13px] break-words"
                          >
                            {r.release.version}
                          </Link>
                        </td>
                        <td className={pad}>
                          <Link
                            href={`/app/apps/${r.app.id}`}
                            className="hover:text-brand"
                          >
                            {whole ? (
                              <AppTag
                                mark={context.marker.ofApp(whole)}
                                name={r.app.name}
                              />
                            ) : (
                              r.app.name
                            )}
                          </Link>
                        </td>
                        {i === 0 && (
                          <td rowSpan={span}>
                            {seen.length > 0 ? (
                              <LocalTime
                                ts={Math.max(...seen)}
                                style="when"
                                now={now}
                              />
                            ) : (
                              <span className="text-muted">No events</span>
                            )}
                          </td>
                        )}
                        {/* Each release's own numbers on its own line: a sum
                            beside the first would read as the first's. */}
                        <td className={`${TD_NUM} ${pad}`}>
                          {r.release.events.toLocaleString("en")}
                        </td>
                        <td className={`${TD_NUM} ${pad}`}>{r.newIssues}</td>
                        {/* Under the first it is its row's last cell, which the sheet
                            would pad as the table's edge. */}
                        <td
                          className={`${TD_NUM} ${pad} ${under ? "!pr-2" : ""}`}
                        >
                          {r.regressions}
                        </td>
                        {i === 0 && (
                          <>
                            <td rowSpan={span}>
                              {marks.length > 0 && (
                                <Marks marks={marks} versions now={now} />
                              )}
                            </td>
                            <td rowSpan={span} className={TD_MENU}>
                              <RowMenuButton />
                            </td>
                          </>
                        )}
                      </tr>
                    );
                  })}
                </ContextRow>
              );
            })}
          </table>
        </div>
      )}
    </div>
  );
}
