import { setting } from "../settings";
import { renderEmail } from "./layout";

export function verificationEmail(url: string) {
  return {
    subject: "Confirm your email address",
    ...renderEmail({
      heading: "Confirm your email address",
      paragraphs: [
        `You created a ${setting("appName")} account with this address. Confirm it to start adding status pages.`,
      ],
      action: { label: "Confirm email", url },
      footer:
        "The link works for one hour. If you did not create an account, ignore this email.",
    }),
  };
}

export function resetPasswordEmail(url: string) {
  return {
    subject: "Reset your password",
    ...renderEmail({
      heading: "Reset your password",
      paragraphs: ["Someone asked to reset the password for this account."],
      action: { label: "Choose a new password", url },
      footer:
        "The link works for one hour. If you did not ask for this, ignore this email and your password stays as it is.",
    }),
  };
}

export function alertAddressEmail(
  source: { pages: string[]; ownerEmail: string },
  url: string,
) {
  const { pages, ownerEmail } = source;
  const asks =
    pages.length === 0
      ? `The ${setting("appName")} account ${ownerEmail} wants the down, slow and recovery alerts of its status pages sent to this address.`
      : pages.length === 1
        ? `The owner of the status page ${pages[0]} on ${setting("appName")} wants its down, slow and recovery alerts sent to this address.`
        : `The owner of the status pages ${joinNames(pages)} on ${setting("appName")} wants their down, slow and recovery alerts sent to this address.`;
  return {
    subject: "Confirm an alert address",
    ...renderEmail({
      heading: "Confirm this alert address",
      paragraphs: [asks],
      action: { label: "Send alerts here", url },
      footer: `Nothing is sent here until the link is used. If you do not know ${
        pages.length === 0
          ? "this account"
          : pages.length === 1
            ? "this page"
            : "these pages"
      }, ignore this email.`,
    }),
  };
}

/** An invitation to join a team, sent to the address the owner or an admin typed. */
export function invitationEmail(
  invite: { inviter: string; team: string; role: string },
  url: string,
) {
  const as = invite.role === "admin" ? "an admin" : "a member";
  return {
    subject: `${invite.inviter} invited you to ${invite.team} on ${setting("appName")}`,
    ...renderEmail({
      heading: `Join ${invite.team} on ${setting("appName")}`,
      paragraphs: [
        `${invite.inviter} invited you to the team ${invite.team} as ${as}.`,
      ],
      action: { label: "See the invitation", url },
      footer:
        "The invitation works for seven days. Sign in or create an account with this address to take it. If you do not know the team, ignore this email.",
    }),
  };
}

/** "A", "A and B", "A, B and C". */
export function joinNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}
