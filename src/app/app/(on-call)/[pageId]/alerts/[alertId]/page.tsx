import { InProject } from "@/components/app/shell/InProject";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { getDrizzle } from "@/db";
import { LocalTime } from "@/components/LocalTime";
import {
  AlertActions,
  AlertIncidentForms,
  AlertNoteForm,
} from "@/components/app/AlertForms";
import { alertIncidents, openIncidentsOnPage } from "@/lib/incident-alerts";
import {
  AlertMeta,
  AlertStatusChip,
  SeverityChip,
} from "@/components/app/AlertList";
import { HeaderActions } from "@/components/app/HeaderActions";
import { MenuButton, type MenuItem } from "@/components/app/Menu";
import { PageHeader } from "@/components/app/PageHeader";
import { AroundThen } from "@/components/app/projects/AroundThen";
import type { AlertLogRow } from "@/db/schema";
import { alertById, alertTimeline, groupMembers } from "@/lib/alert-records";
import { alertWindow } from "@/lib/around";
import { escalationState } from "@/lib/escalation";
import { ownedPage } from "@/lib/dashboard-data";
import { onCallOn } from "@/lib/on-call";
import { alertRow, readDetails } from "@/lib/on-call-views";
import {
  placeAlertsHref,
  placeHref,
  placeOf,
  placeTitle,
} from "@/lib/on-call-place";
import { ruleOfSource } from "@/lib/issue-alerts";
import { logRuleOfSource } from "@/lib/log-alerts";
import { shortId, teamIssue } from "@/lib/issues";
import { canManage } from "@/lib/teams";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Alert" };

const KINDS: Record<AlertLogRow["kind"], string> = {
  triggered: "Triggered",
  retriggered: "Triggered again",
  acknowledged: "Acknowledged",
  unacknowledged: "Unacknowledged",
  resolved: "Resolved",
  note: "Note",
  notified: "Sent",
  repeated: "Sent again",
  paged: "Paged",
  snoozed: "Snoozed",
  grouped: "Grouped",
};

const VIA: Record<string, string> = {
  pagerduty: "PagerDuty Events API v2",
  "pagerduty-v1": "PagerDuty Events API v1",
  opsgenie: "Opsgenie Alert API",
  sentry: "Sentry webhook",
  monitor: "The page's checks",
  issue: "an issue alert rule",
  log: "a log alert rule",
};

/** A section's heading, on the paper above its sheet. */
function Heading({ children }: { children: React.ReactNode }) {
  return <h2 className="display-sm text-[1.25rem]">{children}</h2>;
}

/** A row of a list on a sheet. */
const ROW = "px-4 lg:px-5";

export default async function AlertDetail(
  props: PageProps<"/app/[pageId]/alerts/[alertId]">,
) {
  const { pageId, alertId } = await props.params;
  const { team, page } = await ownedPage(pageId, true);
  if (!onCallOn()) notFound();
  const db = getDrizzle();
  const found = alertById(db, alertId);
  if (!found || found.pageId !== page.id) notFound();
  const row = alertRow(db, found);
  const details = readDetails(found.details);
  const timeline = alertTimeline(db, found.id);
  // The alert it joined, or the alerts that joined it.
  const leader = found.groupedInto ? alertById(db, found.groupedInto) : null;
  const members = groupMembers(db, found.id);
  const escalation = escalationState(db, found.id);
  const linked = alertIncidents(db, found.id);
  const linkedIds = new Set(linked.map((i) => i.id));
  const addable = openIncidentsOnPage(db, page.id)
    .filter((i) => !linkedIds.has(i.id))
    .map((i) => ({ id: i.id, title: i.title, internal: i.internal }));
  // An issue alert names its issue, and the rule that opened it.
  const fromIssue =
    found.via === "issue" ? teamIssue(db, team.id, found.dedupKey) : undefined;
  const rule =
    fromIssue && found.sourceId && canManage(team)
      ? ruleOfSource(db, found.sourceId)
      : undefined;
  // A log alert names the rule that opened it.
  const logRule =
    found.via === "log" && found.sourceId && canManage(team)
      ? logRuleOfSource(db, found.sourceId)
      : undefined;
  // eslint-disable-next-line react-hooks/purity
  const now = Date.now();
  // A project's on-call page is no status page: named and linked by its
  // project, with no incident to post on (src/lib/on-call-place.ts).
  const place = placeOf(db, page);
  const alertsHref = placeAlertsHref(place);
  const more: MenuItem[] = [
    place.internal
      ? { label: placeTitle(place), href: placeHref(place) }
      : { label: "Open the page", href: placeHref(place) },
    {
      label: place.internal ? "Alerts of this project" : "Alerts on this page",
      href: alertsHref,
    },
    ...(linked.length > 0
      ? linked.map((i) => ({
          label: `Incident: ${i.title}`,
          href: `/app/${page.id}/incidents/${i.id}`,
        }))
      : []),
    ...(row.status !== "resolved"
      ? [
          { separator: true } as const,
          ...(place.internal
            ? []
            : [{ label: "Post an incident", href: "#incidents" }]),
          { label: "Add a note", href: "#note" },
        ]
      : []),
  ];
  return (
    <div>
      {/* The sidebar shows the alert's project, whatever was open before. */}
      <InProject id={page.projectId} />
      <PageHeader
        crumbs={[
          { href: "/app/on-call", label: "On-call" },
          { href: alertsHref, label: "Alerts" },
        ]}
        title={
          <>
            <span className="text-muted">#{row.number}</span> {row.summary}
          </>
        }
        beside={
          <span className="flex flex-wrap items-center gap-2">
            <SeverityChip severity={row.severity} />
            <AlertStatusChip status={row.status} snoozed={row.snoozed} />
          </span>
        }
        sub={
          <>
            {place.internal ? (
              <Link href={placeHref(place)} className="link">
                {placeTitle(place)}
              </Link>
            ) : (
              <>On {page.name}</>
            )}
            . <AlertMeta row={row} now={now} />
          </>
        }
        actions={
          <HeaderActions>
            <AlertActions
              alertId={row.id}
              status={row.status}
              snoozed={row.snoozed}
              snooze
            />
            <MenuButton items={more} label={`More for alert #${row.number}`} />
          </HeaderActions>
        }
      />
      {/* Senders' descriptions, notes and keys can hold a path or URL with no spaces. */}
      <div className="max-w-[48rem] space-y-10 break-words">
        {(logRule || fromIssue || escalation || leader) && (
          <section className="space-y-2 text-[14.5px]">
            {logRule && (
              <p>
                From the log alert rule{" "}
                <Link
                  href={`/app/apps/${logRule.appId}/log-alerts/${logRule.ruleId}`}
                  className="link"
                >
                  {row.from}
                </Link>
                .
              </p>
            )}
            {fromIssue && (
              <p>
                Issue{" "}
                <Link
                  href={`/app/issues/${fromIssue.issue.id}`}
                  className="link"
                >
                  {shortId(fromIssue.app.slug, fromIssue.issue.num)}
                </Link>
                , {fromIssue.issue.status}
                {rule && (
                  <>
                    , through the rule{" "}
                    <Link
                      href={`/app/apps/${rule.appId}/alerts/${rule.ruleId}`}
                      className="link"
                    >
                      {row.from}
                    </Link>
                  </>
                )}
                . Resolving one resolves the other.
              </p>
            )}
            {escalation && (
              <p>
                {row.status === "triggered" ? "Paging" : "Paged"} through{" "}
                {escalation.policy}, level {escalation.level + 1} of{" "}
                {escalation.levels}.
                {row.status === "triggered" && escalation.nextAt !== null && (
                  <>
                    {" "}
                    Next level{" "}
                    <LocalTime ts={escalation.nextAt} style="when" now={now} />.
                  </>
                )}
              </p>
            )}
            {leader && (
              <p>
                Grouped into{" "}
                <Link
                  href={`/app/${page.id}/alerts/${leader.id}`}
                  className="link"
                >
                  #{leader.number} {leader.summary}
                </Link>
                , which pages for it.
              </p>
            )}
          </section>
        )}
        {members.length > 0 && (
          <section>
            <Heading>Grouped</Heading>
            <ul className="sheet sheet-list mt-3">
              {members.map((m) => (
                <li
                  key={m.id}
                  className={`flex flex-wrap items-baseline gap-x-2 py-2.5 text-[14.5px] ${ROW}`}
                >
                  <Link
                    href={`/app/${page.id}/alerts/${m.id}`}
                    className="font-medium underline-offset-4 hover:underline"
                  >
                    <span className="text-muted">#{m.number}</span> {m.summary}
                  </Link>
                  <span className="text-muted text-[13.5px]">
                    opened <LocalTime ts={m.createdAt} style="when" now={now} />
                  </span>
                </li>
              ))}
            </ul>
          </section>
        )}
        {(details.description ||
          details.fields.length > 0 ||
          details.links.length > 0 ||
          details.tags.length > 0) && (
          <section>
            <Heading>Details</Heading>
            <div className={`sheet mt-3 space-y-3 py-4 ${ROW}`}>
              {details.description && (
                <p className="text-[14.5px] whitespace-pre-wrap">
                  {details.description}
                </p>
              )}
              {details.fields.length > 0 && (
                <dl className="grid grid-cols-[minmax(0,12rem)_minmax(0,1fr)] gap-x-4 gap-y-1 text-[14.5px]">
                  {details.fields.map(([k, v]) => (
                    <div key={k} className="contents">
                      <dt className="text-muted break-words">{k}</dt>
                      <dd className="break-words whitespace-pre-wrap">{v}</dd>
                    </div>
                  ))}
                </dl>
              )}
              {details.links.length > 0 && (
                <ul className="space-y-1 text-[14.5px]">
                  {details.links.map((l) => (
                    <li key={l.href}>
                      <a
                        href={l.href}
                        className="link"
                        target="_blank"
                        rel="noreferrer"
                      >
                        {l.text}
                      </a>
                    </li>
                  ))}
                </ul>
              )}
              {details.tags.length > 0 && (
                <p className="text-muted text-[13.5px]">
                  Tags: {details.tags.join(", ")}
                </p>
              )}
            </div>
          </section>
        )}
        <AroundThen
          teamId={team.id}
          page={page}
          what="alert"
          moment={found.createdAt}
          window={alertWindow(found.createdAt, now)}
          now={now}
        />
        <section>
          <Heading>Timeline</Heading>
          <ol className="sheet sheet-list mt-3">
            {timeline.map((entry) => (
              <li key={entry.id} className={`py-3 text-[14.5px] ${ROW}`}>
                <span className="font-medium">{KINDS[entry.kind]}</span>
                {entry.by ? ` by ${entry.by}` : ""}
                <span className="text-muted">
                  {", "}
                  <LocalTime ts={entry.at} style="dateTime" now={now} />
                </span>
                {entry.body && (
                  <p className="mt-1 whitespace-pre-wrap">{entry.body}</p>
                )}
              </li>
            ))}
          </ol>
          <p className="text-muted mt-2 text-[13.5px]">
            Came in through {VIA[found.via] ?? found.via}, dedup key{" "}
            {found.dedupKey}.
          </p>
          <div id="note" className="mt-5 scroll-mt-24">
            <AlertNoteForm alertId={row.id} />
          </div>
        </section>
        {!place.internal && (
          <section id="incidents" className="scroll-mt-24">
            <Heading>Incidents</Heading>
            {linked.length === 0 ? (
              <p className={`sheet mt-3 py-3 text-[14.5px] ${ROW}`}>
                Not on an incident.
              </p>
            ) : (
              <ul className="sheet sheet-list mt-3">
                {linked.map((i) => (
                  <li
                    key={i.id}
                    className={`flex flex-wrap items-baseline gap-x-2 py-2.5 text-[14.5px] ${ROW}`}
                  >
                    <Link
                      href={`/app/${page.id}/incidents/${i.id}`}
                      className="font-medium underline-offset-4 hover:underline"
                    >
                      {i.title}
                    </Link>
                    <span className="text-muted text-[13.5px]">
                      {i.internal ? "Internal" : "On the page"}
                      {i.resolvedAt !== null ? ", resolved" : ""}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            {row.status !== "resolved" && (
              <div className="mt-4">
                <AlertIncidentForms
                  alertId={row.id}
                  summary={row.summary}
                  intro={`Alert #${row.number} from ${row.from}: ${row.summary}`}
                  openIncidents={addable}
                />
              </div>
            )}
          </section>
        )}
      </div>
    </div>
  );
}
