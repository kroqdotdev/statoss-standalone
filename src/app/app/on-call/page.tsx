import type { Metadata } from "next";
import { and, eq, inArray, isNull } from "drizzle-orm";
import Link from "next/link";
import { getDrizzle } from "@/db";
import { alertSource, incident, incidentAlert } from "@/db/schema";
import {
  AlertList,
  type AlertIncidentLink,
  type AlertListRow,
} from "@/components/app/AlertList";
import { AlertProjectPicker } from "@/components/app/AlertToolbar";
import { PageHeader } from "@/components/app/PageHeader";
import { SegmentedLinks } from "@/components/app/SegmentedLinks";
import { escalationState } from "@/lib/escalation";
import {
  alertCounts,
  alertPickQuery,
  alertPicker,
  alertRows,
  onCallPages,
  onCallTabs,
  pickAlertPages,
  rowProjects,
} from "@/lib/on-call-views";
import { requireTeam } from "@/lib/session";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "On-call" };

const STATES = ["open", "acknowledged", "resolved"] as const;
type State = (typeof STATES)[number];

const STATE_LABELS: Record<State, string> = {
  open: "Open",
  acknowledged: "Acknowledged",
  resolved: "Resolved",
};

const EMPTY: Record<State, string> = {
  open: "Nothing open.",
  acknowledged: "Nothing acknowledged.",
  resolved: "None resolved yet.",
};

/** Alerts resolved on these pages, however long ago. */
const RESOLVED_SHOWN = 50;

function stateOf(value: string): State {
  return (STATES as readonly string[]).includes(value)
    ? (value as State)
    : "open";
}

/** The list in a state, the pick of a project or a page kept. */
function href(state: State, pick: { page?: string; project?: string }): string {
  const q = new URLSearchParams();
  if (state !== "open") q.set("state", state);
  if (pick.page) q.set("page", pick.page);
  if (pick.project) q.set("project", pick.project);
  const s = q.toString();
  return `/app/on-call${s ? `?${s}` : ""}`;
}

/** The open incident each alert is on, if any, in one read. */
function incidentsOf(ids: string[]): Map<string, AlertIncidentLink> {
  const out = new Map<string, AlertIncidentLink>();
  if (ids.length === 0) return out;
  for (const r of getDrizzle()
    .select({
      alertId: incidentAlert.alertId,
      id: incident.id,
      title: incident.title,
    })
    .from(incidentAlert)
    .innerJoin(incident, eq(incident.id, incidentAlert.incidentId))
    .where(
      and(inArray(incidentAlert.alertId, ids), isNull(incident.resolvedAt)),
    )
    .all())
    if (!out.has(r.alertId)) out.set(r.alertId, { id: r.id, title: r.title });
  return out;
}

/**
 * Every page's alerts in one list: open ones first (those nobody has
 * acknowledged on top), or the acknowledged or resolved ones, of every
 * project, of one (?project=), or on one page (?page=).
 */
export default async function OnCall(props: PageProps<"/app/on-call">) {
  const { team } = await requireTeam();
  const params = await props.searchParams;
  const state = stateOf(String(params.state ?? ""));
  const db = getDrizzle();
  // The team's own pages and their projects: an id from the address picks
  // only among them.
  const pages = onCallPages(db, team.id);
  const pick = pickAlertPages(pages, params);
  const ids = pick.pageIds;
  const kept = alertPickQuery(pick);
  const byId = new Map(pages.map((p) => [p.id, p]));
  // With several projects each row says whose it is.
  const projectOf = rowProjects(pages);
  // eslint-disable-next-line react-hooks/purity
  const now = Date.now();

  // Every count on the screen is the pick's: the three states and the
  // Alerts tab. The sidebar and the band keep counting the whole team.
  const counts = alertCounts(db, ids);

  const listed =
    state === "resolved"
      ? alertRows(db, ids, "resolved", RESOLVED_SHOWN)
      : alertRows(db, ids, "open").filter(
          (r) => state === "open" || r.status === "acknowledged",
        );
  const incidents = incidentsOf(listed.map((r) => r.id));
  const rows: AlertListRow[] = listed.map((row) => {
    // Who it is paging, while it waits.
    const e = row.status === "triggered" ? escalationState(db, row.id) : null;
    return {
      row,
      pageName: byId.get(row.pageId)?.name ?? "A page",
      internal: byId.get(row.pageId)?.internal ?? false,
      project: projectOf(row.pageId),
      paging: e
        ? {
            text: `Paging through ${e.policy}, level ${e.level + 1} of ${e.levels}.`,
            nextAt: e.nextAt,
          }
        : null,
      incident: incidents.get(row.id) ?? null,
    };
  });

  const hasSources =
    ids.length > 0 &&
    db
      .select({ id: alertSource.id })
      .from(alertSource)
      .where(and(inArray(alertSource.pageId, ids), eq(alertSource.kind, "key")))
      .get() !== undefined;

  return (
    <>
      {/* The area's header (OnCallHeader), its Alerts tab counting the pick. */}
      <PageHeader
        title="On-call"
        tabsLabel="On-call sections"
        tabs={onCallTabs(counts.waiting)}
      />
      <div className="flex flex-wrap items-center gap-3">
        <SegmentedLinks
          label="State"
          segments={[
            {
              href: href("open", kept),
              label: STATE_LABELS.open,
              count: counts.open,
              current: state === "open",
            },
            {
              href: href("acknowledged", kept),
              label: STATE_LABELS.acknowledged,
              count: counts.acknowledged,
              current: state === "acknowledged",
            },
            {
              href: href("resolved", kept),
              label: STATE_LABELS.resolved,
              count: counts.resolved,
              current: state === "resolved",
            },
          ]}
        />
        <AlertProjectPicker
          picker={alertPicker(pages, pick)}
          state={state === "open" ? "" : state}
        />
      </div>
      <AlertList
        rows={rows}
        now={now}
        empty={EMPTY[state]}
        action={
          // Sources go on a status page or a project's on-call.
          !hasSources && (
            <Link href="/app/on-call/sources" className="btn-secondary btn-sm">
              Add a source
            </Link>
          )
        }
      />
    </>
  );
}
