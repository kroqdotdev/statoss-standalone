import { onCallOn } from "@/lib/on-call";
import { mailState } from "@/app/app/mail";
import { InProject } from "@/components/app/shell/InProject";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { getDrizzle } from "@/db";
import { AlertSettingsForm } from "@/components/app/AlertSettingsForm";
import {
  DeliveryRecord,
  deliveryState,
  deliveryWentWrong,
} from "@/components/app/DeliveryRecord";
import { TestAlertForm } from "@/components/app/DestinationsForm";
import { EmptyState } from "@/components/app/EmptyState";
import { PageHeader } from "@/components/app/PageHeader";
import { SettingsSection } from "@/components/app/SettingsSection";
import {
  accountDestinations,
  destinationName,
  KIND_NAMES,
  MEMBER_PREFIX,
  OWNER_EMAIL,
  pageTicked,
  tickedMembers,
} from "@/lib/alert-destinations";
import { latestByDestination, listDeliveries } from "@/lib/deliveries";
import { teamPolicies } from "@/lib/escalation";
import { onCallPageFound } from "@/lib/on-call-page";
import { onCallFor } from "@/lib/on-call-place";
import { teamProject } from "@/lib/projects";
import { requireTeam } from "@/lib/session";
import { canManage, teamMembers } from "@/lib/teams";
import { testFailure } from "@/lib/test-alert";

export const dynamic = "force-dynamic";

export async function generateMetadata(
  props: PageProps<"/app/on-call/projects/[projectId]">,
): Promise<Metadata> {
  const [{ projectId }, { team }] = await Promise.all([
    props.params,
    requireTeam(),
  ]);
  const p = teamProject(getDrizzle(), team.id, projectId);
  return { title: p ? onCallFor(p.name) : "On-call" };
}

/**
 * A project's on-call where it has no status page: its on-call page
 * (src/lib/on-call-page.ts) holds its alerts, and here are that page's
 * alert settings: where they go, who is paged, how long an
 * acknowledgement lasts. A project whose on-call is one of its status
 * pages has these on that page's Notifications tab, and is sent there.
 */
export default async function ProjectOnCall(
  props: PageProps<"/app/on-call/projects/[projectId]">,
) {
  const { projectId } = await props.params;
  const { session, team } = await requireTeam();
  const db = getDrizzle();
  const p = teamProject(db, team.id, projectId);
  if (!p) notFound();
  const page = onCallPageFound(db, team.id, p.id);
  if (page && !page.internal) redirect(`/app/${page.id}/settings/alerts`);
  const title = onCallFor(p.name);
  const alertsHref = `/app/on-call?project=${encodeURIComponent(p.id)}`;
  const header = (
    <PageHeader
      crumbs={[{ href: "/app/on-call", label: "On-call" }]}
      title={title}
      sub={
        <>
          Its alerts are under{" "}
          <Link href={alertsHref} className="link">
            Alerts
          </Link>
          , its keys under{" "}
          <Link href="/app/on-call/sources" className="link">
            Sources
          </Link>
          .
        </>
      }
    />
  );
  if (!page)
    return (
      <div>
        <InProject id={p.id} />
        {header}
        <div className="max-w-[44rem]">
          <EmptyState
            action={
              canManage(team) && (
                <Link
                  href="/app/on-call/sources"
                  className="btn-secondary btn-sm"
                >
                  Add a source
                </Link>
              )
            }
          >
            No sources or alert rules yet.
          </EmptyState>
        </div>
      </div>
    );

  const manager = canManage(team);
  const record = listDeliveries(db, page.id, "alert");
  // eslint-disable-next-line react-hooks/purity
  const now = Date.now();
  // A destination whose newest send from here went wrong says so.
  const failures = new Map(
    [...latestByDestination(record, (r) => r.destinationId)]
      .filter(([, r]) => deliveryWentWrong(r))
      .map(([id, r]) => [
        id,
        testFailure(
          r.channel,
          r.status === "failed"
            ? (r.answer ?? "refused")
            : deliveryState(r, now),
          "the last alert",
        ),
      ]),
  );
  const ticked = new Set(pageTicked(db, page.id).map((d) => d.id));
  const tickedPeople = new Set(tickedMembers(db, page.id));
  return (
    <div>
      {/* The sidebar shows this project's sections, as its pages would. */}
      <InProject id={p.id} />
      {header}
      <div className="max-w-[48rem]">
        <AlertSettingsForm
          onCallOnly
          page={{
            id: page.id,
            alertsEnabled: page.alertsEnabled,
            alertOwnerEmail: page.alertOwnerEmail,
            repeatAlertMinutes: page.repeatAlertMinutes,
            monthlyReport: false,
          }}
          ownerEmail={team.ownerEmail}
          mail={mailState(session.user)}
          ownerFailure={failures.get(OWNER_EMAIL) ?? null}
          monthlyReport={false}
          destinations={accountDestinations(db, team.id).map((d) => ({
            id: d.id,
            name: destinationName(d),
            kind: KIND_NAMES[d.kind],
            ticked: ticked.has(d.id),
            waiting: d.confirmedAt === null,
            secret: d.kind === "webhook" ? d.secret : null,
            failure: failures.get(d.id) ?? null,
          }))}
          members={teamMembers(db, team.id)
            .filter((m) => m.userId !== team.id)
            .map((m) => ({
              userId: m.userId,
              name: m.name,
              email: m.email,
              ticked: tickedPeople.has(m.userId),
              failure: failures.get(`${MEMBER_PREFIX}${m.userId}`) ?? null,
            }))}
          // Slack's way back lands on a status page's tab, which this is not.
          slackConnect={false}
          escalation={
            onCallOn() && manager
              ? {
                  policies: teamPolicies(db, team.id).map((x) => ({
                    id: x.id,
                    name: x.name,
                  })),
                  current: page.escalationPolicyId,
                }
              : null
          }
          ack={manager ? { current: page.ackTimeoutMinutes } : null}
        />
        <SettingsSection
          title="Test notification"
          description="A sample alert to every destination ticked above."
        >
          <TestAlertForm pageId={page.id} alertsEnabled={page.alertsEnabled} />
        </SettingsSection>
        <SettingsSection
          title="Sent notifications"
          description="What went out for the project's alerts, and what each destination answered."
        >
          <DeliveryRecord
            rows={record}
            now={now}
            heading={false}
            empty="No alert has been sent yet."
          />
        </SettingsSection>
      </div>
    </div>
  );
}
