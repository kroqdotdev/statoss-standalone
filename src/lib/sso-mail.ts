import { and, eq, isNotNull, lte } from "drizzle-orm";
import type { Db } from "@/db";
import { ssoProvider } from "@/db/schema";
import { renderEmail } from "./emails/layout";
import { env } from "./env";
import { noreplyFrom, sendMail } from "./mail";
import { setting } from "./settings";
import { domainsOf } from "./sso";
import { teamMembers } from "./teams";

/*
 * What a team's owner and admins are told about its single sign-on: every
 * change, whoever made it, and a SAML certificate running out.
 */

export type SsoChange = "on" | "off" | "required" | "optional";

const CHANGES: Record<SsoChange, (domain: string) => string> = {
  on: (d) => `Single sign-on for ${d} is on`,
  off: (d) => `Single sign-on for ${d} was removed`,
  required: (d) => `Single sign-on is now required for ${d}`,
  optional: (d) => `Single sign-on is no longer required for ${d}`,
};

function managers(db: Db, teamId: string): string[] {
  return teamMembers(db, teamId)
    .filter((m) => m.role === "owner" || m.role === "admin")
    .map((m) => m.email);
}

function settingsUrl(): string {
  return `${env.appUrl.replace(/\/$/, "")}/app/account/sso`;
}

/** Tells the team's owner and admins about a change and who made it. */
export async function tellSsoChange(
  db: Db,
  teamId: string,
  domain: string,
  change: SsoChange,
  by: string,
): Promise<void> {
  const subject = CHANGES[change](domain);
  for (const to of managers(db, teamId))
    await sendMail({
      from: noreplyFrom(),
      to,
      subject,
      ...renderEmail({
        heading: subject,
        paragraphs: [`By ${by}.`],
        action: { label: "Open the settings", url: settingsUrl() },
      }),
    }).catch((err: unknown) => console.error("[sso] mail failed", err));
}

/** The setup link, to the IT admin it was made for. */
export async function sendSetupLink(
  to: string,
  team: string,
  from: { name: string; email: string },
  url: string,
): Promise<void> {
  const subject = `Set up single sign-on for ${team} on ${setting("appName")}`;
  await sendMail({
    from: noreplyFrom(),
    to,
    replyTo: from.email,
    subject,
    ...renderEmail({
      heading: subject,
      paragraphs: [
        `${from.name || from.email} asked you to connect ${team}'s identity provider to ${setting("appName")}. You need no account there. The link works for 7 days.`,
      ],
      action: { label: "Set up single sign-on", url },
    }),
  });
}

const DAY = 24 * 60 * 60_000;

/**
 * Once a day: a live SAML connection whose certificate runs out within 30
 * days, and again within 7, gets its team told once for each.
 */
export async function warnExpiringCertificates(
  db: Db,
  now: number,
): Promise<void> {
  const soon = db
    .select()
    .from(ssoProvider)
    .where(
      and(
        eq(ssoProvider.status, "active"),
        isNotNull(ssoProvider.certExpiresAt),
        lte(ssoProvider.certExpiresAt, new Date(now + 30 * DAY)),
      ),
    )
    .all();
  for (const p of soon) {
    if (!p.organizationId || !p.certExpiresAt) continue;
    const days = p.certExpiresAt.getTime() - now <= 7 * DAY ? 7 : 30;
    if (p.certWarnedDays !== null && p.certWarnedDays <= days) continue;
    db.update(ssoProvider)
      .set({ certWarnedDays: days })
      .where(eq(ssoProvider.id, p.id))
      .run();
    const domain = domainsOf(p)[0];
    const date = p.certExpiresAt.toISOString().slice(0, 10);
    const subject = `The SAML certificate for ${domain} expires on ${date}`;
    for (const to of managers(db, p.organizationId))
      await sendMail({
        from: noreplyFrom(),
        to,
        subject,
        ...renderEmail({
          heading: subject,
          paragraphs: [
            "Sign-ins stop working when it expires. Add the new certificate in your identity provider, then give StatOSS its new metadata.",
          ],
          action: { label: "Open the settings", url: settingsUrl() },
        }),
      }).catch((err: unknown) => console.error("[sso] mail failed", err));
  }
}
