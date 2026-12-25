import nodemailer, { type Transporter } from "nodemailer";
import { env } from "./env";
import { MailOffError } from "./mail-off";
import { recordMail } from "./metrics";
import { setting } from "./settings";

export interface Mail {
  /** The From header. */
  from: string;
  to: string;
  subject: string;
  text: string;
  html?: string;
  /** Sets the List-Unsubscribe headers, for mail to subscribers. */
  listUnsubscribe?: string;
  /** Where a reply goes, when not to the sender. */
  replyTo?: string;
  /** Threading: the Message-ID this answers, and the thread's before it, each "<id>". */
  inReplyTo?: string;
  references?: string[];
}

/**
 * Resolves with the mail provider's id for the message when it gives one
 * (Amazon SES answers "250 Ok <id>"), which its later reports name.
 */
export type SendMail = (mail: Mail) => Promise<string | null | void>;

const globals = globalThis as {
  __statossMailer?: Transporter;
  __statossSubscriberMailer?: Transporter;
};

type Smtp = NonNullable<typeof env.smtp>;

function makeTransport(smtp: Smtp): Transporter {
  return nodemailer.createTransport({
    host: smtp.host,
    port: smtp.port,
    secure: smtp.port === 465,
    // Never fall back to a plain-text session, unless told that the server
    // (one on the same machine or network) has no TLS.
    requireTLS: smtp.port !== 465 && !smtp.plain,
    ignoreTLS: smtp.plain,
    ...(smtp.user ? { auth: { user: smtp.user, pass: smtp.pass ?? "" } } : {}),
    // A few connections are reused across a subscriber run, and a stalled
    // server gives up in seconds rather than nodemailer's ten minutes.
    pool: true,
    maxConnections: 3,
    // Held under the provider's rate; above it the provider refuses the mail.
    ...(smtp.perSecond ? { rateDelta: 1000, rateLimit: smtp.perSecond } : {}),
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 30_000,
  });
}

/** The account that carries sign-in mail and the owner's alerts. */
function transport(): Transporter | undefined {
  const smtp = env.smtp;
  if (!smtp) return undefined;
  globals.__statossMailer ??= makeTransport(smtp);
  return globals.__statossMailer;
}

/**
 * The account that carries mail to a page's subscribers: its own
 * connections when SUBSCRIBER_SMTP_HOST is set, so a run to a thousand
 * subscribers does not queue ahead of the owner's own alerts; otherwise
 * the main one.
 */
function subscriberTransport(): Transporter | undefined {
  const smtp = env.subscriberSmtp;
  if (!smtp) return transport();
  globals.__statossSubscriberMailer ??= makeTransport(smtp);
  return globals.__statossSubscriberMailer;
}

/**
 * Sends one email through the configured SMTP server. Without SMTP settings
 * the mail is logged instead, which keeps development sign-ups working. In
 * production that is an error: an alert that was only logged must not count
 * as sent.
 */
export const sendMail: SendMail = (mail) => deliver(transport(), mail);

/** Mail to a page's subscribers, through the subscriber account when there is one. */
export const sendSubscriberMail: SendMail = (mail) =>
  deliver(subscriberTransport(), mail);

/**
 * Whether an address can never receive mail: anything under .invalid
 * (RFC 2606). Nothing is sent there, so nothing bounces.
 */
export function undeliverable(to: string): boolean {
  return /\.invalid>?\s*$/i.test(to.trim());
}

async function deliver(
  t: Transporter | undefined,
  mail: Mail,
): Promise<string | null> {
  if (undeliverable(mail.to)) return null;
  if (!t) {
    if (process.env.NODE_ENV === "production") {
      recordMail(false);
      throw new MailOffError();
    }
    console.warn(
      `[mail] SMTP is not configured. Would send "${mail.subject}" to ${mail.to}\n${mail.text}`,
    );
    return null;
  }
  try {
    const id = await send(t, mail);
    recordMail(true);
    return id;
  } catch (err) {
    recordMail(false);
    throw err;
  }
}

/** The provider's id in an SMTP answer: SES's "250 Ok 0107019a...-000000". */
export function providerMessageId(response: unknown): string | null {
  if (typeof response !== "string") return null;
  return (
    /^250 Ok ([0-9a-f]{16}-[0-9a-f-]{20,}-[0-9a-f]{6})\s*$/i.exec(
      response,
    )?.[1] ?? null
  );
}

async function send(t: Transporter, mail: Mail): Promise<string | null> {
  const info = await t.sendMail({
    from: mail.from,
    to: mail.to,
    subject: mail.subject,
    text: mail.text,
    html: mail.html,
    ...(mail.replyTo ? { replyTo: mail.replyTo } : {}),
    ...(mail.inReplyTo ? { inReplyTo: mail.inReplyTo } : {}),
    ...(mail.references && mail.references.length > 0
      ? { references: mail.references }
      : {}),
    ...(mail.listUnsubscribe
      ? {
          list: {
            unsubscribe: { url: mail.listUnsubscribe, comment: "Unsubscribe" },
          },
          headers: { "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
        }
      : {}),
  });
  return providerMessageId((info as { response?: unknown }).response);
}

/** A From header. Nothing in the name can end it or start another. */
function sender(name: string, address: string): string {
  return `"${name.replace(/["\\<>\r\n]/g, "")}" <${address}>`;
}

export function noreplyFrom(): string {
  return sender(setting("appName"), env.mailFromNoreply);
}

/**
 * A status page's own sender, for mail to its subscribers: "Northwind
 * status" at the noreply address. A name that already ends in "status"
 * is left so.
 */
export function pageFrom(pageName: string): string {
  // Nothing that could end the quoted name or start another header, pass
  // for an address, or turn the text around; cut on whole characters.
  const clean = Array.from(
    pageName
      .replace(/[\u0000-\u001f\u007f]+/g, " ")
      .replace(/[\u202a-\u202e\u2066-\u2069\u200e\u200f]/g, "")
      .replace(/["\\<>@]/g, "")
      .replace(/\s+/g, " ")
      .trim(),
  )
    .slice(0, 60)
    .join("")
    .trim();
  if (clean === "") return noreplyFrom();
  const name = /\bstatus$/i.test(clean) ? clean : `${clean} status`;
  return `"${name}" <${env.mailFromNoreply}>`;
}

export function alertsFrom(): string {
  return sender(`${setting("appName")} alerts`, env.mailFromAlerts);
}
