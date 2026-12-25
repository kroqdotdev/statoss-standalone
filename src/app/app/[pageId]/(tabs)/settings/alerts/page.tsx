import type { Metadata } from "next";
import { pageFromFile } from "@/app/app/config-file";
import { mailState } from "@/app/app/mail";
import { AlertSettingsForm } from "@/components/app/AlertSettingsForm";
import { TestAlertForm } from "@/components/app/DestinationsForm";
import { SettingsSection } from "@/components/app/SettingsSection";
import { canManage, teamMembers } from "@/lib/teams";
import { onCallOn } from "@/lib/on-call";
import { teamPolicies } from "@/lib/escalation";
import { ownedPage } from "@/lib/dashboard-data";
import {
  DeliveryRecord,
  deliveryState,
  deliveryWentWrong,
} from "@/components/app/DeliveryRecord";
import { latestByDestination, listDeliveries } from "@/lib/deliveries";
import {
  accountDestinations,
  destinationName,
  KIND_NAMES,
  MAX_DESTINATIONS,
  MAX_PAGE_DESTINATIONS,
  MEMBER_PREFIX,
  OWNER_EMAIL,
  tickedMembers,
  pageTicked,
} from "@/lib/alert-destinations";
import { slackSubscribeEnabled } from "@/lib/slack-subscribe";
import { testFailure } from "@/lib/test-alert";
import { getDrizzle } from "@/db";

export const metadata: Metadata = { title: "Notifications" };

/** What came back from "Connect Slack", by the notice in the address. */
const SLACK_NOTICES: Record<string, { ok: boolean; text: string }> = {
  connected: { ok: true, text: "Slack connected, ticked for this page." },
  failed: { ok: false, text: "Slack did not connect. Try again." },
  off: {
    ok: false,
    text: "Slack is not set up on this server. It needs SLACK_CLIENT_ID and SLACK_CLIENT_SECRET.",
  },
  full: {
    ok: false,
    text: `The account keeps at most ${MAX_DESTINATIONS} destinations. Remove one under Settings, Destinations first.`,
  },
  "page-full": {
    ok: false,
    text: `This page sends to at most ${MAX_PAGE_DESTINATIONS} destinations. Untick one first.`,
  },
};

export default async function AlertSettings(
  props: PageProps<"/app/[pageId]/settings/alerts">,
) {
  const [{ pageId }, searchParams] = await Promise.all([
    props.params,
    props.searchParams,
  ]);
  const { session, team, page } = await ownedPage(pageId);
  const db = getDrizzle();
  const record = listDeliveries(db, page.id, "alert");
  // eslint-disable-next-line react-hooks/purity
  const now = Date.now();
  // A destination whose newest send from this page failed, bounced or was
  // marked as spam says so under its name. Rows from before destinations
  // had ids are left out: they cannot say which one they were.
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
  const destinations = accountDestinations(db, team.id).map((d) => ({
    id: d.id,
    name: destinationName(d),
    kind: KIND_NAMES[d.kind],
    ticked: ticked.has(d.id),
    waiting: d.confirmedAt === null,
    secret: d.kind === "webhook" ? d.secret : null,
    failure: failures.get(d.id) ?? null,
  }));
  const notice =
    typeof searchParams.slack === "string"
      ? SLACK_NOTICES[searchParams.slack]
      : undefined;
  const ownerFailure = failures.get(OWNER_EMAIL);
  const tickedPeople = new Set(tickedMembers(db, page.id));
  const members = teamMembers(db, team.id)
    .filter((m) => m.userId !== team.id)
    .map((m) => ({
      userId: m.userId,
      name: m.name,
      email: m.email,
      ticked: tickedPeople.has(m.userId),
      failure: failures.get(`${MEMBER_PREFIX}${m.userId}`) ?? null,
    }));
  const manager = canManage(team);
  return (
    <>
      {notice && (
        <p
          role="status"
          className={`mb-6 text-[14.5px] ${notice.ok ? "" : "text-fail"}`}
        >
          {notice.text}
        </p>
      )}
      <AlertSettingsForm
        page={{
          id: page.id,
          alertsEnabled: page.alertsEnabled,
          alertOwnerEmail: page.alertOwnerEmail,
          repeatAlertMinutes: page.repeatAlertMinutes,
          monthlyReport: page.monthlyReport,
        }}
        ownerEmail={team.ownerEmail}
        mail={mailState(session.user)}
        fromFile={pageFromFile(db, page)}
        ownerFailure={ownerFailure ?? null}
        monthlyReport={true}
        destinations={destinations}
        members={members}
        slackConnect={slackSubscribeEnabled()}
        escalation={
          onCallOn() && manager
            ? {
                policies: teamPolicies(db, team.id).map((p) => ({
                  id: p.id,
                  name: p.name,
                })),
                current: page.escalationPolicyId,
              }
            : null
        }
        ack={onCallOn() && manager ? { current: page.ackTimeoutMinutes } : null}
        subscriberOutage={{ minutes: page.subscriberOutageMinutes }}
        regionHold={{ minutes: page.regionHoldMinutes }}
      />
      <SettingsSection
        title="Test notification"
        description="A sample alert to every destination ticked above."
      >
        <TestAlertForm pageId={page.id} alertsEnabled={page.alertsEnabled} />
      </SettingsSection>
      <SettingsSection
        title="Sent notifications"
        description="What went out from this page, and what each destination answered."
      >
        <DeliveryRecord
          rows={record}
          now={now}
          heading={false}
          empty="No alert has been sent from this page yet."
        />
      </SettingsSection>
    </>
  );
}
