import { renderEmail, type EmailBrand } from "./layout";
import { formatMailMoment, formatMailWindow } from "../format";
import { STATUS_LABELS, type IncidentStatus } from "../incidents";

export interface SubscriberMessage {
  subject: string;
  heading: string;
  paragraphs: string[];
  /** Where the button goes: the incident's own page. */
  url: string;
}

/** One incident's page under a status page. */
export function incidentPageUrl(pageUrl: string, incidentId: string): string {
  return `${pageUrl.replace(/\/$/, "")}/incidents/${encodeURIComponent(incidentId)}`;
}

/**
 * The email subscribers get for an incident update, whoever posted it. A
 * maintenance window says when it is planned, start and end, and its first
 * notice names the work and when it starts in the subject.
 */
export function incidentMessage(
  page: { name: string; url: string },
  incident: {
    id: string;
    title: string;
    kind: "incident" | "maintenance";
    startedAt: number;
    endsAt: number | null;
    /** When subscribers were first told; null or left out for this first notice. */
    notifiedAt?: number | null;
  },
  update: { status: string; body: string; createdAt: number },
): SubscriberMessage {
  const label =
    update.status in STATUS_LABELS
      ? STATUS_LABELS[update.status as IncidentStatus]
      : update.status;
  const maintenance = incident.kind === "maintenance";
  // A window's first notice names its start; later ones say what they are.
  const subject = !maintenance
    ? `${page.name}: ${incident.title} (${label.toLowerCase()})`
    : update.status === "completed"
      ? `${page.name} maintenance: ${incident.title} (completed)`
      : incident.notifiedAt == null
        ? `${page.name} maintenance: ${incident.title}, ${formatMailMoment(incident.startedAt)}`
        : `${page.name} maintenance: ${incident.title} (update)`;
  return {
    subject,
    heading: maintenance ? `Maintenance: ${incident.title}` : incident.title,
    paragraphs: [
      ...update.body.split(/\n\s*\n/).filter((p) => p.trim() !== ""),
      ...(maintenance &&
      incident.endsAt !== null &&
      update.status !== "completed"
        ? [
            `Planned for ${formatMailWindow(incident.startedAt, incident.endsAt)}.`,
          ]
        : []),
      `Status: ${label}. Posted ${formatMailMoment(update.createdAt)}.`,
    ],
    url: incidentPageUrl(page.url, incident.id),
  };
}

/** How far ahead a reminder goes out. */
export type ReminderLead = "day" | "hour";

/** The reminder a day or an hour before a maintenance window starts. */
export function maintenanceReminderMessage(
  page: { name: string; url: string },
  window: {
    id: string;
    title: string;
    startedAt: number;
    endsAt: number | null;
  },
  lead: ReminderLead = "hour",
): SubscriberMessage {
  return {
    subject: `${page.name}: ${window.title} starts in ${lead === "day" ? "24 hours" : "an hour"}`,
    heading: `Maintenance: ${window.title}`,
    paragraphs: [
      window.endsAt !== null
        ? `Planned for ${formatMailWindow(window.startedAt, window.endsAt)}.`
        : `Starts ${formatMailMoment(window.startedAt)}.`,
    ],
    url: incidentPageUrl(page.url, window.id),
  };
}

/** The page's name and logo at the top of what its subscribers get. */
export type SubscriberBrand = EmailBrand;

/** The email that confirms an address before anything else is sent. */
export function confirmSubscriptionMessage(
  page: { name: string },
  confirmUrl: string,
  /** Names of the monitors chosen on the form, or empty for the whole page. */
  chosen: string[] = [],
  brand?: SubscriberBrand,
) {
  return {
    subject: `Confirm updates from ${page.name}`,
    ...renderEmail({
      heading: `Get updates from ${page.name}`,
      paragraphs: [
        `Someone entered this address on the ${page.name} status page. Confirm it to get an email about incidents, planned maintenance and recoveries.`,
        ...(chosen.length > 0
          ? [`Only for ${chosen.join(", ")}, as chosen on the page.`]
          : []),
      ],
      action: { label: "Confirm", url: confirmUrl },
      footer:
        "If that was not you, ignore this email and nothing more will be sent.",
      brand,
    }),
  };
}

/** The link that signs a viewer in to a private page. */
export function viewerLinkMessage(
  page: { name: string },
  link: string,
  brand?: SubscriberBrand,
) {
  return {
    subject: `Sign in to the ${page.name} status page`,
    ...renderEmail({
      heading: `Sign in to the ${page.name} status page`,
      paragraphs: ["The link works once, for 15 minutes."],
      action: { label: "Open the status page", url: link },
      footer: "If you did not ask for it, ignore this email.",
      brand,
    }),
  };
}

/** To someone added to a private page's list. */
export function viewerInviteMessage(
  page: { name: string },
  url: string,
  brand?: SubscriberBrand,
) {
  return {
    subject: `You can see the ${page.name} status page`,
    ...renderEmail({
      heading: `You can see the ${page.name} status page`,
      paragraphs: ["Sign in there with this address."],
      action: { label: "Open the status page", url },
      brand,
    }),
  };
}

/** One subscriber's copy, with the manage and unsubscribe links at the bottom. */
export function renderSubscriberMail(
  message: SubscriberMessage,
  unsubscribeUrl: string,
  page: { name: string },
  brand?: SubscriberBrand,
  manageUrl?: string,
) {
  return {
    subject: message.subject,
    ...renderEmail({
      heading: message.heading,
      paragraphs: message.paragraphs,
      action: { label: "Open the status page", url: message.url },
      footer: `You subscribed on the ${page.name} status page.`,
      manage: manageUrl,
      unsubscribe: unsubscribeUrl,
      brand,
    }),
  };
}
