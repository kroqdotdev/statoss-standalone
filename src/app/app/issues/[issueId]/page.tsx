import { requireTeam } from "@/lib/session";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { and, asc, eq } from "drizzle-orm";
import type { StoredEvent } from "../../../../../intake/event";
import { CopyButton } from "@/components/app/CopyButton";
import { HeaderActions } from "@/components/app/HeaderActions";
import { AppTag } from "@/components/app/AppMark";
import { LevelMark } from "@/components/app/LevelMark";
import { PageHeader } from "@/components/app/PageHeader";
import { SeriesChart } from "@/components/app/charts/SeriesChart";
import { SegmentedLinks } from "@/components/app/SegmentedLinks";
import {
  CommentForm,
  IssueControls,
} from "@/components/app/issues/IssueControls";
import { EventView, eventMarkdown } from "@/components/app/issues/EventView";
import { IssueIncidentForms } from "@/components/app/issues/IssueIncidentForms";
import { OpenInAgent } from "@/components/app/issues/OpenInAgent";
import { InProject } from "@/components/app/shell/InProject";
import { LocalTime } from "@/components/LocalTime";
import { getDrizzle } from "@/db";
import { statusPage } from "@/db/schema";
import { visiblePage } from "@/lib/page-visibility";
import { agentLinks, issuePrompt } from "@/lib/agent-links";
import { chartWindow, deployMarkers } from "@/lib/app-dashboard";
import { SchemaLookup, appSchema, colorValue } from "@/lib/app-schema";
import { clickhouse } from "@/lib/clickhouse";
import { areaContext } from "@/lib/filters-server";
import { issueIncidents, teamOpenIncidents } from "@/lib/incident-alerts";
import { issueAlerts } from "@/lib/issue-alerts";
import {
  findEvent,
  tagSummaries,
  type FoundEvent,
  type TagSummary,
} from "@/lib/issue-events";
import {
  hashStats,
  issueActivityLines,
  issueHashes,
  markSeen,
  shortId,
  teamIssue,
} from "@/lib/issues";
import { issuer } from "@/lib/oauth";
import { onCallOn } from "@/lib/on-call";
import { releaseIds } from "@/lib/releases";
import { areaPath, projectPath } from "@/lib/scope";
import { canManage, teamMembers } from "@/lib/teams";
import {
  IssueLogsSection,
  issueLogLines,
} from "@/components/app/logs/IssueLogs";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Issue" };

type Params = Record<string, string | string[] | undefined>;

function one(v: string | string[] | undefined): string {
  return (Array.isArray(v) ? v[0] : v) ?? "";
}

const ACTIVITY: Record<string, string> = {
  "first-seen": "First seen",
  resolved: "Resolved",
  unresolved: "Reopened",
  archived: "Archived",
  unarchived: "Unarchived",
  regressed: "Regressed",
  "resolve-next": "Set to resolve in the next release",
  priority: "Priority set to",
  assigned: "Assigned to",
  merged: "Merged",
};

/** A tag's name as the app's schema has it, with the unit it counts in. */
function tagLabel(lookup: SchemaLookup, key: string): string {
  if (key === "statoss.category") return "Category";
  if (key === "statoss.level") return "App level";
  const f = lookup.field(key);
  return f.unit ? `${f.label} (${f.unit})` : f.label;
}

function Heading({ children }: { children: React.ReactNode }) {
  return <h2 className="display-sm text-[1.15rem]">{children}</h2>;
}

function TagBars({
  tags,
  lookup,
}: {
  tags: TagSummary[];
  lookup: SchemaLookup;
}) {
  return (
    <div className="space-y-4">
      {tags.map((t) => (
        <div key={t.key}>
          <p className="text-muted text-[12.5px] font-medium">
            {tagLabel(lookup, t.key)}
          </p>
          <ul className="mt-1 space-y-1">
            {t.values.map((v) => {
              const share = t.total > 0 ? v.count / t.total : 0;
              return (
                <li key={v.value} className="relative text-[12.5px]">
                  <span
                    aria-hidden="true"
                    className="bg-chart-tint absolute inset-y-0 left-0 rounded-sm"
                    style={{ width: `${Math.max(2, share * 100)}%` }}
                  />
                  <span className="relative flex justify-between gap-2 px-1.5 py-0.5">
                    <span className="truncate">{v.value || "(empty)"}</span>
                    <span className="text-muted tabular-nums">
                      {Math.round(share * 100)}%
                    </span>
                  </span>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </div>
  );
}

/** A figure in the rail: the label and the number beside it. */
function Seen({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="border-rule flex items-baseline justify-between gap-3 border-b py-2 text-[13.5px]">
      <dt className="text-muted">{label}</dt>
      <dd className="font-display text-right text-[16px] font-medium tabular-nums">
        {children}
      </dd>
    </div>
  );
}

export default async function IssuePage(
  props: PageProps<"/app/issues/[issueId]">,
) {
  const { issueId } = await props.params;
  const params = (await props.searchParams) as Params;
  const { session, team } = await requireTeam();
  const db = getDrizzle();
  const found = teamIssue(db, team.id, issueId);
  if (!found) notFound();
  const { issue: it, app } = found;
  const lookup = new SchemaLookup(appSchema(db, app));
  const level = lookup.level(it.level);
  const category = lookup.category(it.category);
  // eslint-disable-next-line react-hooks/purity
  const now = Date.now();
  markSeen(db, session.user.id, it.id, now);
  const context = await areaContext(team.id, session.user.id, params);
  const marks = context.marker;
  // The issue's own address names no project: the page says which it is
  // in, and its way back is that project's Issues.
  const project = marks.project(app.projectId);
  const home = project ? { base: projectPath(project.id) } : context.scope;
  // The filter's range up to now, in the bars it has on every chart.
  const win = chartWindow(context.filter.range, now);
  const from = win.from;
  const hashes = issueHashes(db, it.id);
  const which = one(params.event) || "latest";
  const ch = clickhouse();
  let event: FoundEvent | null = null;
  let stored: StoredEvent | null = null;
  let tags: TagSummary[] = [];
  let counts: { events: number; users: number } | null = null;
  /** Its events a bar; null when they could not be read. */
  let bars: number[] | null = null;
  let failed = !ch;
  if (ch)
    try {
      const [e, t, s] = await Promise.all([
        findEvent(ch, app.num, hashes, which),
        tagSummaries(ch, app.num, hashes, from),
        hashStats(
          ch,
          [app.num],
          hashes,
          context.filter.env,
          win.from,
          win.to,
          win.buckets,
        ),
      ]);
      event = e;
      tags = t;
      counts = { events: 0, users: 0 };
      for (const c of s.counts.values()) {
        counts.events += c.events;
        counts.users += c.users;
      }
      // Each of its hashes has its own bars: the issue's are their sum.
      const sum = Array<number>(win.buckets).fill(0);
      for (const hash of s.spark.values())
        for (let i = 0; i < win.buckets; i++) sum[i] += hash[i] ?? 0;
      bars = sum;
      if (e) stored = JSON.parse(e.body) as StoredEvent;
    } catch (err) {
      console.error("[issue] events not read", err);
      failed = true;
    }
  const id = shortId(app.slug, it.num);
  const releasePages = releaseIds(db, app.id, [
    it.firstRelease,
    it.lastRelease,
  ]);
  const version = (v: string) => {
    const page = releasePages.get(v);
    return page ? (
      <Link href={`/app/releases/${page}`} className="link">
        {v}
      </Link>
    ) : (
      v
    );
  };
  const members = teamMembers(db, team.id).map((m) => ({
    id: m.userId,
    name: m.name || m.email,
  }));
  const activity = issueActivityLines(db, it.id);
  const waiting =
    it.status === "unresolved" &&
    it.resolveAfter !== null &&
    it.resolvedInRelease === null;
  // On-call: the issue's alerts, and the incidents it is behind.
  const onCall = onCallOn();
  const alerts = onCall ? issueAlerts(db, team.id, it.id) : [];
  const incidents = onCall ? issueIncidents(db, it.id) : [];
  const linked = new Set(incidents.map((i) => i.id));
  const pages = onCall
    ? db
        .select({ id: statusPage.id, name: statusPage.name })
        .from(statusPage)
        .where(and(eq(statusPage.userId, team.id), visiblePage))
        .orderBy(asc(statusPage.name))
        .all()
    : [];
  const openAlert = alerts.find((a) => a.status !== "resolved");
  // Logs: the shown event's trace, else its app's five minutes before it.
  const logs = await issueLogLines(db, team.id, app, hashes, event?.id ?? null);
  const eventHref = (target: string) =>
    `/app/issues/${it.id}?event=${encodeURIComponent(target)}`;
  // The prompt for a coding agent, from the event shown.
  const prompt = issuePrompt({
    shortId: id,
    url: `${issuer()}/app/issues/${it.id}`,
    mcpUrl: `${issuer()}/api/v1/mcp`,
    title: it.title,
    culprit: it.culprit,
    app: { name: app.name, slug: app.slug, repository: app.repository },
    event: stored,
  });
  const state =
    it.status === "unresolved" && it.substatus !== "ongoing"
      ? it.substatus
      : it.status;
  return (
    <div data-page="wide">
      <InProject id={project?.id ?? null} />
      <PageHeader
        crumbs={[
          ...(project
            ? [{ href: projectPath(project.id), label: project.name }]
            : []),
          { href: areaPath(home, "issues"), label: "Issues" },
        ]}
        title={
          <span className="flex items-start gap-3">
            <LevelMark
              like={level.like}
              color={colorValue(level.color)}
              className="mt-[0.55em] size-3.5"
            />
            <span className="min-w-0 break-words">{it.title}</span>
          </span>
        }
        sub={
          <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="text-ink font-mono text-[13px]">{id}</span>
            <Link
              href={`/app/apps/${app.id}`}
              className="text-ink hover:text-brand max-w-full min-w-0 font-medium"
            >
              <AppTag mark={marks.ofApp(app)} name={app.name} />
            </Link>
            <span>{level.label}</span>
            {category && (
              <span className="inline-flex items-center gap-1">
                <span
                  aria-hidden="true"
                  style={{ background: colorValue(category.color) }}
                  className="inline-block size-1.5 rounded-full"
                />
                {category.label}
              </span>
            )}
            {it.culprit && (
              <span className="font-mono text-[13px] break-all">
                {it.culprit}
              </span>
            )}
            <span
              className={`chip capitalize ${state === "regressed" ? "bg-fail-tint text-fail" : state === "resolved" ? "bg-up-tint text-up" : "bg-bg-sunken text-muted"}`}
            >
              {state}
            </span>
          </span>
        }
        actions={
          <HeaderActions>
            <IssueControls
              issueId={it.id}
              status={it.status}
              priority={it.priority}
              assigneeId={it.assigneeId}
              members={members}
              waiting={waiting}
            />
          </HeaderActions>
        }
      />
      {waiting && (
        <p className="text-muted -mt-4 mb-6 text-[13.5px]">
          Resolves when a release after{" "}
          {it.resolveAfter ? (
            <span className="font-mono">{it.resolveAfter}</span>
          ) : (
            "now"
          )}{" "}
          reports in.
        </p>
      )}
      {bars && (
        <section className="mb-10">
          <Heading>Events over time</Heading>
          <div className="sheet mt-3 p-4">
            <SeriesChart
              series={[
                {
                  key: "events",
                  label: "Events",
                  // One issue's events are volume: ink. Its level is said by its mark.
                  color: null,
                  points: bars,
                  total: bars.reduce((n, b) => n + b, 0),
                },
              ]}
              from={win.from}
              to={win.to}
              bucketMs={(win.to - win.from) / win.buckets}
              // Its project's deploys, as every chart marks them.
              markers={
                project
                  ? deployMarkers(db, team.id, project.id, win.from, win.to)
                  : []
              }
              now={now}
              title="Events over time"
            />
          </div>
        </section>
      )}
      <div className="grid gap-10 lg:grid-cols-[minmax(0,1fr)_17rem]">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <Heading>Event</Heading>
            {event && (
              <span className="text-muted font-mono text-[12px]">
                {event.id.slice(0, 12)}
              </span>
            )}
            <span className="flex flex-wrap items-center gap-2 sm:ml-auto">
              <SegmentedLinks
                label="Which event"
                segments={[
                  {
                    href: eventHref("latest"),
                    label: "Latest",
                    current: which === "latest",
                  },
                  {
                    href: eventHref("first"),
                    label: "First",
                    current: which === "first",
                  },
                ]}
              />
              {event?.previous && (
                <Link
                  href={eventHref(event.previous.id)}
                  className="btn-ghost btn-sm"
                >
                  Older
                </Link>
              )}
              {event?.next && (
                <Link
                  href={eventHref(event.next.id)}
                  className="btn-ghost btn-sm"
                >
                  Newer
                </Link>
              )}
              {stored && (
                <CopyButton
                  text={eventMarkdown(it.title, id, stored)}
                  label="Copy as Markdown"
                  className="btn-ghost btn-sm"
                />
              )}
              <OpenInAgent
                prompt={prompt}
                links={agentLinks(prompt, app.repository)}
                repositoryHref={
                  !app.repository && canManage(team)
                    ? `/app/apps/${app.id}/settings#repository`
                    : null
                }
              />
            </span>
          </div>
          <div className="mt-4">
            {failed ? (
              <p className="text-muted text-[14.5px]">
                Events are not available right now.
              </p>
            ) : stored ? (
              <EventView event={stored} now={now} />
            ) : (
              <p className="text-muted text-[14.5px]">
                No event kept for this issue.
              </p>
            )}
          </div>
          {logs && <IssueLogsSection logs={logs} app={app} now={now} />}
        </div>
        <aside className="space-y-8">
          <section>
            <Heading>Seen</Heading>
            <dl className="mt-1">
              <Seen label="First seen">
                <LocalTime ts={it.firstSeen} style="when" now={now} />
              </Seen>
              <Seen label="Last seen">
                <LocalTime ts={it.lastSeen} style="when" now={now} />
              </Seen>
              <Seen label={`Events, ${context.filter.range}`}>
                {counts ? counts.events.toLocaleString("en") : "?"}
              </Seen>
              <Seen label="Users">
                {counts ? counts.users.toLocaleString("en") : "?"}
              </Seen>
            </dl>
            {(it.firstRelease || it.lastRelease) && (
              <dl className="mt-3 space-y-1.5 text-[13px]">
                {it.firstRelease && it.firstRelease === it.lastRelease && (
                  <div>
                    <dt className="text-muted">Seen in</dt>
                    <dd className="font-mono text-[12.5px] break-all">
                      {version(it.firstRelease)}
                    </dd>
                  </div>
                )}
                {it.firstRelease && it.firstRelease !== it.lastRelease && (
                  <div>
                    <dt className="text-muted">First seen in</dt>
                    <dd className="font-mono text-[12.5px] break-all">
                      {version(it.firstRelease)}
                    </dd>
                  </div>
                )}
                {it.lastRelease && it.firstRelease !== it.lastRelease && (
                  <div>
                    <dt className="text-muted">
                      {it.firstRelease ? "Last seen in" : "Last in"}
                    </dt>
                    <dd className="font-mono text-[12.5px] break-all">
                      {version(it.lastRelease)}
                    </dd>
                  </div>
                )}
              </dl>
            )}
          </section>
          {onCall && (
            <section>
              <Heading>Alerts</Heading>
              {alerts.length === 0 ? (
                <p className="text-muted mt-2 text-[13px]">None.</p>
              ) : (
                <ul className="mt-2 space-y-1.5 text-[13px]">
                  {alerts.map((a) => (
                    <li key={a.id}>
                      <Link
                        href={`/app/${a.pageId}/alerts/${a.id}`}
                        className="link"
                      >
                        #{a.number} on {a.pageName}
                      </Link>
                      <span className="text-muted">
                        , {a.status}
                        {a.rule ? `, ${a.rule}` : ""}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}
          {onCall && (
            <section>
              <Heading>Incidents</Heading>
              {incidents.length === 0 && (
                <p className="text-muted mt-2 text-[13px]">
                  Not on an incident.
                </p>
              )}
              {incidents.length > 0 && (
                <ul className="mt-2 space-y-1.5 text-[13px]">
                  {incidents.map((i) => (
                    <li key={i.id}>
                      <Link
                        href={`/app/${i.pageId}/incidents/${i.id}`}
                        className="link"
                      >
                        {i.title}
                      </Link>
                      <span className="text-muted">
                        , {i.pageName}
                        {i.internal ? ", internal" : ""}
                        {i.resolvedAt !== null ? ", resolved" : ""}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
              <div className="mt-3">
                <IssueIncidentForms
                  issueId={it.id}
                  title={`${id} ${it.title}`}
                  intro={`${id} in ${app.name}: ${it.title}`}
                  pages={pages}
                  pageId={
                    [openAlert?.pageId, app.pageId].find((id) =>
                      pages.some((p) => p.id === id),
                    ) ??
                    pages[0]?.id ??
                    ""
                  }
                  openIncidents={teamOpenIncidents(db, team.id).filter(
                    (i) => !linked.has(i.id),
                  )}
                />
              </div>
            </section>
          )}
          {tags.length > 0 && (
            <section>
              <Heading>Tags</Heading>
              <div className="mt-3">
                <TagBars tags={tags} lookup={lookup} />
              </div>
            </section>
          )}
          <section>
            <Heading>Activity</Heading>
            <div className="mt-3">
              <CommentForm issueId={it.id} />
            </div>
            <ol className="mt-4 space-y-3">
              {activity.map((a) => (
                <li key={a.id} className="text-[13px]">
                  <p className="text-muted text-[12px]">
                    {a.who ? `${a.who}, ` : ""}
                    <LocalTime ts={a.createdAt} style="when" now={now} />
                  </p>
                  {a.kind === "comment" ? (
                    <p className="mt-0.5 break-words whitespace-pre-wrap">
                      {a.body}
                    </p>
                  ) : (
                    <p className="mt-0.5">
                      {ACTIVITY[a.kind] ?? a.kind}
                      {a.kind === "merged"
                        ? ` ${a.body
                            .split(",")
                            .map((n) => shortId(app.slug, Number(n)))
                            .join(", ")}`
                        : a.kind === "regressed" && a.body
                          ? ` in ${a.body}`
                          : a.kind === "resolve-next" && a.body
                            ? `, after ${a.body}`
                            : a.body &&
                                a.kind !== "archived" &&
                                a.kind !== "resolve-next"
                              ? ` ${a.body}`
                              : ""}
                    </p>
                  )}
                </li>
              ))}
            </ol>
          </section>
        </aside>
      </div>
    </div>
  );
}
