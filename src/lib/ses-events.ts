import { createVerify } from "node:crypto";
import { and, eq, isNull, or } from "drizzle-orm";
import type { Db } from "@/db";
import { delivery, subscriber, type Delivery } from "@/db/schema";

/**
 * What Amazon SES reports about mail it took from us, as Amazon SNS posts
 * it to /api/ses/events: delivered, delayed, bounced or marked as spam.
 * Each notice is signed by SNS; one that is not, or that comes from a topic
 * we did not name, changes nothing. A report lands on the delivery row that
 * carries the message's id. A subscriber whose address bounced for good,
 * or who marked the mail as spam, is dropped, as a refused send would drop
 * them after three tries.
 */

/** The fields of an SNS message that go into its signature, in order. */
const SIGNED_NOTIFICATION = [
  "Message",
  "MessageId",
  "Subject",
  "Timestamp",
  "TopicArn",
  "Type",
] as const;
const SIGNED_SUBSCRIPTION = [
  "Message",
  "MessageId",
  "SubscribeURL",
  "Timestamp",
  "Token",
  "TopicArn",
  "Type",
] as const;

/** A notice older than this is refused, so a captured one cannot be replayed later. */
const MAX_AGE_MS = 60 * 60_000;

export interface SnsMessage {
  Type: string;
  MessageId: string;
  TopicArn: string;
  Message: string;
  Timestamp: string;
  SignatureVersion: string;
  Signature: string;
  SigningCertURL: string;
  Subject?: string;
  SubscribeURL?: string;
  Token?: string;
}

/** The text SNS signed: each present field's name and value, a line each. */
export function signedText(msg: SnsMessage): string {
  const fields =
    msg.Type === "Notification" ? SIGNED_NOTIFICATION : SIGNED_SUBSCRIPTION;
  let text = "";
  for (const name of fields) {
    const value = msg[name];
    if (value === undefined) continue;
    text += `${name}\n${value}\n`;
  }
  return text;
}

/**
 * Only SNS's own signing certificates: over HTTPS from an SNS host, named
 * as SNS names them, with nothing else in the address. So a forged notice
 * cannot make us fetch anything but one of the few real certificates.
 */
export function trustedCertUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return (
      u.protocol === "https:" &&
      u.port === "" &&
      u.search === "" &&
      /^sns\.[a-z0-9-]+\.amazonaws\.com$/.test(u.hostname) &&
      /^\/SimpleNotificationService-[0-9a-f]{32}\.pem$/.test(u.pathname)
    );
  } catch {
    return false;
  }
}

/** Only SNS's own confirmation address for this topic's subscription. */
export function trustedSubscribeUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return (
      u.protocol === "https:" &&
      /^sns\.[a-z0-9-]+\.amazonaws\.com$/.test(u.hostname) &&
      u.searchParams.get("Action") === "ConfirmSubscription"
    );
  } catch {
    return false;
  }
}

/** SNS signs with one certificate a region at a time, rotated rarely. */
const MAX_CERTS = 8;
/** An address that did not give a certificate is not asked again for this long. */
const CERT_RETRY_MS = 10 * 60_000;
const certs = new Map<string, Promise<string>>();
const certFailedAt = new Map<string, number>();

/**
 * The certificate at a trusted address, fetched once: requests for it at
 * the same time share the fetch, and a failed address is left alone for a
 * while, so a burst of forged notices costs at most one request to AWS.
 */
function certificate(url: string, fetchFn: typeof fetch): Promise<string> {
  const known = certs.get(url);
  if (known) return known;
  const failed = certFailedAt.get(url);
  if (failed !== undefined && Date.now() - failed < CERT_RETRY_MS)
    return Promise.reject(new Error("certificate failed lately"));
  const pending = (async () => {
    const res = await fetchFn(url, {
      signal: AbortSignal.timeout(10_000),
      redirect: "error",
    });
    if (!res.ok) throw new Error(`certificate answered ${res.status}`);
    const pem = await res.text();
    if (
      pem.length > 16_384 ||
      !/-----BEGIN (CERTIFICATE|PUBLIC KEY)-----/.test(pem)
    )
      throw new Error("not a certificate");
    return pem;
  })();
  if (certs.size >= MAX_CERTS)
    certs.delete(certs.keys().next().value as string);
  certs.set(url, pending);
  pending.catch(() => {
    certs.delete(url);
    if (certFailedAt.size >= MAX_CERTS * 4) certFailedAt.clear();
    certFailedAt.set(url, Date.now());
  });
  return pending;
}

/** Whether SNS signed this message, with the certificate it names. */
export async function verifySns(
  msg: SnsMessage,
  fetchFn: typeof fetch,
): Promise<boolean> {
  if (!trustedCertUrl(msg.SigningCertURL)) return false;
  // SHA-256 only: our topics are set to SignatureVersion 2, and a SHA-1
  // signature is open to a collision made on a topic someone else owns.
  if (msg.SignatureVersion !== "2") return false;
  const pem = await certificate(msg.SigningCertURL, fetchFn);
  const verify = createVerify("RSA-SHA256");
  verify.update(signedText(msg), "utf8");
  return verify.verify(pem, msg.Signature, "base64");
}

/** The parts of an SES event this reads. */
export interface SesEvent {
  eventType?: string;
  notificationType?: string;
  mail?: {
    messageId?: string;
    destination?: string[];
    source?: string;
    commonHeaders?: { subject?: string };
  };
  bounce?: {
    bounceType?: string;
    bounceSubType?: string;
    bouncedRecipients?: Array<{
      emailAddress?: string;
      diagnosticCode?: string;
      status?: string;
    }>;
  };
  complaint?: {
    complaintFeedbackType?: string;
    complainedRecipients?: Array<{ emailAddress?: string }>;
  };
  delivery?: { smtpResponse?: string };
  deliveryDelay?: {
    delayType?: string;
    delayedRecipients?: Array<{
      emailAddress?: string;
      diagnosticCode?: string;
    }>;
  };
  reject?: { reason?: string };
  failure?: { errorMessage?: string };
}

type Report = NonNullable<Delivery["report"]>;

/** A report never goes back from a final word to a passing one. */
const RANK: Record<Report, number> = {
  delayed: 0,
  delivered: 1,
  bounced: 2,
  complained: 3,
};

/** What an event says about the message, in the record's words, or null for events it does not read. */
export function reportOf(
  event: SesEvent,
): { report: Report; detail: string | null; dropSubscriber: boolean } | null {
  const type = event.eventType ?? event.notificationType;
  const clip = (s: string | undefined | null) =>
    s ? s.replace(/\s+/g, " ").trim().slice(0, 300) : null;
  switch (type) {
    case "Delivery":
      return { report: "delivered", detail: null, dropSubscriber: false };
    case "DeliveryDelay":
      return {
        report: "delayed",
        detail: clip(
          event.deliveryDelay?.delayedRecipients?.[0]?.diagnosticCode ??
            event.deliveryDelay?.delayType,
        ),
        dropSubscriber: false,
      };
    case "Bounce": {
      const permanent = event.bounce?.bounceType === "Permanent";
      const recipient = event.bounce?.bouncedRecipients?.[0];
      return {
        report: "bounced",
        detail: clip(
          recipient?.diagnosticCode ??
            [event.bounce?.bounceType, event.bounce?.bounceSubType]
              .filter(Boolean)
              .join(", "),
        ),
        dropSubscriber: permanent,
      };
    }
    case "Complaint":
      return {
        report: "complained",
        detail: clip(event.complaint?.complaintFeedbackType),
        dropSubscriber: true,
      };
    case "Reject":
      return {
        report: "bounced",
        detail: clip(`Rejected by Amazon SES: ${event.reject?.reason ?? ""}`),
        dropSubscriber: false,
      };
    case "Rendering Failure":
      return {
        report: "bounced",
        detail: clip(event.failure?.errorMessage),
        dropSubscriber: false,
      };
    default:
      return null;
  }
}

/**
 * Puts what SES reported on the delivery row for the message. Returns what
 * happened, for the log: the report, whether a row carried the id, and
 * whether a subscriber was dropped.
 */
export interface Applied {
  report: Report | null;
  /** The delivery row the message was on, when it was on one. */
  row: Pick<Delivery, "pageId" | "kind"> | null;
  /** A subscriber removed, or an unconfirmed sign-up dropped. */
  dropped: "subscriber" | "sign-up" | null;
}

export function applySesEvent(db: Db, event: SesEvent, now: number): Applied {
  const read = reportOf(event);
  const id = event.mail?.messageId;
  if (!read || !id) return { report: null, row: null, dropped: null };
  const row = db
    .select()
    .from(delivery)
    .where(eq(delivery.messageId, id))
    .get();
  if (!row) {
    // Not a recorded send, such as a subscription confirmation: an address
    // that bounced for good or complained will never confirm.
    const addresses = event.mail?.destination ?? [];
    let dropped = false;
    if (read.dropSubscriber)
      for (const email of addresses)
        dropped =
          db
            .delete(subscriber)
            .where(
              and(eq(subscriber.email, email), isNull(subscriber.confirmedAt)),
            )
            .run().changes > 0 || dropped;
    return {
      report: read.report,
      row: null,
      dropped: dropped ? "sign-up" : null,
    };
  }
  if (row.report === null || RANK[read.report] >= RANK[row.report])
    db.update(delivery)
      .set({ report: read.report, reportDetail: read.detail, reportAt: now })
      .where(eq(delivery.id, row.id))
      .run();
  let dropped = false;
  if (read.dropSubscriber && row.kind === "subscriber" && row.subscriberId)
    dropped =
      db
        .delete(subscriber)
        .where(
          or(
            eq(subscriber.id, row.subscriberId),
            // The same address signed up again since: gone as well.
            and(
              eq(subscriber.pageId, row.pageId),
              eq(subscriber.email, row.target),
            ),
          ),
        )
        .run().changes > 0;
  return {
    report: read.report,
    row: { pageId: row.pageId, kind: row.kind },
    dropped: dropped ? "subscriber" : null,
  };
}

/**
 * One POST from SNS, checked: signed by SNS, from one of `topics`, not
 * old. A subscription is confirmed here; a notice's message goes to
 * `handle`. Answers 200 for anything SNS signed that was handled, so it
 * does not send it again, and 403 for anything it did not sign.
 */
export async function receiveSns(
  body: string,
  deps: {
    fetch: typeof fetch;
    now: number;
    topics: string[];
    /** How old a notice may be; an hour unless a topic retries for longer. */
    maxAgeMs?: number;
  },
  handle: (message: string) => Promise<{ status: number; note: string }>,
): Promise<{ status: number; note: string }> {
  if (deps.topics.length === 0) return { status: 404, note: "not set up" };
  let msg: SnsMessage;
  try {
    msg = JSON.parse(body) as SnsMessage;
  } catch {
    return { status: 400, note: "not JSON" };
  }
  if (
    typeof msg?.Type !== "string" ||
    typeof msg.TopicArn !== "string" ||
    typeof msg.Signature !== "string" ||
    typeof msg.SigningCertURL !== "string" ||
    typeof msg.Timestamp !== "string" ||
    typeof msg.Message !== "string"
  )
    return { status: 400, note: "not an SNS message" };
  if (!deps.topics.includes(msg.TopicArn))
    return { status: 403, note: `topic ${msg.TopicArn} is not ours` };
  const age = deps.now - Date.parse(msg.Timestamp);
  if (!Number.isFinite(age) || age > (deps.maxAgeMs ?? MAX_AGE_MS))
    return { status: 403, note: "too old" };
  const signed = await verifySns(msg, deps.fetch).catch(() => false);
  if (!signed) return { status: 403, note: "bad signature" };
  if (msg.Type === "SubscriptionConfirmation") {
    if (!msg.SubscribeURL || !trustedSubscribeUrl(msg.SubscribeURL))
      return { status: 403, note: "untrusted SubscribeURL" };
    const res = await deps.fetch(msg.SubscribeURL, {
      signal: AbortSignal.timeout(10_000),
      redirect: "error",
    });
    void res.body?.cancel().catch(() => {});
    return {
      status: res.ok ? 200 : 502,
      note: `subscription to ${msg.TopicArn} ${res.ok ? "confirmed" : `answered ${res.status}`}`,
    };
  }
  if (msg.Type !== "Notification")
    return { status: 200, note: `${msg.Type} ignored` };
  return handle(msg.Message);
}

/** A report on our sent mail, from /api/ses/events. */
export async function handleSnsPost(
  body: string,
  deps: { db: Db; fetch: typeof fetch; now: number; topics: string[] },
): Promise<{ status: number; note: string }> {
  return receiveSns(body, deps, async (message) => {
    let event: SesEvent;
    try {
      event = JSON.parse(message) as SesEvent;
    } catch {
      return { status: 200, note: "notice is not JSON" };
    }
    const result = applySesEvent(deps.db, event, deps.now);
    return {
      status: 200,
      note: `${event.eventType ?? event.notificationType ?? "?"} for ${event.mail?.messageId ?? "?"}: ${
        result.row ? "recorded" : "no delivery row"
      }${result.dropped ? `, ${result.dropped} dropped` : ""}`,
    };
  });
}
