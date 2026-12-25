import type { Metadata } from "next";
import { mailState } from "@/app/app/mail";
import { asc, eq } from "drizzle-orm";
import { getDrizzle } from "@/db";
import { project, statusPage } from "@/db/schema";
import {
  AddDestinationForm,
  DestinationRow,
} from "@/components/app/AccountDestinations";
import { FormSection } from "@/components/app/FormSection";
import {
  accountDestinations,
  destinationName,
  KIND_NAMES,
  MAX_DESTINATIONS,
  pagesByDestination,
} from "@/lib/alert-destinations";
import { placeTitle } from "@/lib/on-call-place";
import { joinNames } from "@/lib/emails/account";
import { requireTeam } from "@/lib/session";
import { slackSubscribeEnabled } from "@/lib/slack-subscribe";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Destinations" };

const SLACK_NOTICES: Record<string, { ok: boolean; text: string }> = {
  connected: {
    ok: true,
    text: "Slack connected. Tick the pages whose alerts go there.",
  },
  failed: { ok: false, text: "Slack did not connect. Try again." },
  off: {
    ok: false,
    text: "Slack is not set up on this server. It needs SLACK_CLIENT_ID and SLACK_CLIENT_SECRET.",
  },
  full: {
    ok: false,
    text: `The account keeps at most ${MAX_DESTINATIONS} destinations. Remove one first.`,
  },
};

export default async function AccountAlerts(
  props: PageProps<"/app/account/alerts">,
) {
  const [{ session, team }, searchParams] = await Promise.all([
    requireTeam(),
    props.searchParams,
  ]);
  const db = getDrizzle();
  // Status pages, and projects' on-call pages as "On-call for Shop".
  const pages = db
    .select({
      id: statusPage.id,
      name: statusPage.name,
      internal: statusPage.internal,
      projectId: statusPage.projectId,
      projectName: project.name,
      alertOwnerEmail: statusPage.alertOwnerEmail,
    })
    .from(statusPage)
    .leftJoin(project, eq(project.id, statusPage.projectId))
    .where(eq(statusPage.userId, team.id))
    .orderBy(asc(statusPage.createdAt), asc(statusPage.id))
    .all()
    .map((p) => ({ ...p, name: placeTitle(p) }));
  const used = pagesByDestination(db, team.id);
  const destinations = accountDestinations(db, team.id).map((d) => ({
    id: d.id,
    kind: d.kind,
    kindName: KIND_NAMES[d.kind],
    name: destinationName(d),
    // An address, and a channel Slack connected, are not typed over.
    target:
      d.kind === "email" || (d.kind === "slack" && d.externalId)
        ? null
        : d.target,
    // A bot's or an application's token stays on the server.
    secret: d.kind === "ntfy" || d.kind === "webhook" ? d.secret : null,
    eu: d.eu,
    emergency: d.emergency,
    waiting: d.confirmedAt === null,
    pageIds: used.get(d.id) ?? [],
  }));
  const ownerPages = pages.filter((p) => p.alertOwnerEmail).map((p) => p.name);
  const notice =
    typeof searchParams.slack === "string"
      ? SLACK_NOTICES[searchParams.slack]
      : undefined;
  const choices = pages.map((p) => ({ id: p.id, name: p.name }));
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
      <FormSection
        title="Where alerts can go"
        description="Each page picks from this list under its Settings, Notifications."
      >
        <ul className="sheet sheet-list">
          <li className="py-3 text-[14.5px]">
            <p className="font-medium break-words">{team.ownerEmail}</p>
            <p className="text-muted mt-0.5 text-[13.5px]">
              Email, the account&apos;s address.{" "}
              {ownerPages.length === 0
                ? "No page uses it."
                : `Used by ${joinNames(ownerPages)}.`}
            </p>
          </li>
          {destinations.map((d) => (
            <DestinationRow key={d.id} destination={d} pages={choices} />
          ))}
        </ul>
      </FormSection>
      <FormSection
        title="Add a destination"
        description="Pick the kind, then where it goes."
      >
        <AddDestinationForm
          pages={choices}
          slackConnect={
            slackSubscribeEnabled() ? "/app/account/alerts/slack" : null
          }
          mail={mailState(session.user)}
        />
      </FormSection>
    </>
  );
}
