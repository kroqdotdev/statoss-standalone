import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { SignupForm } from "@/components/auth/SignupForm";
import { getDrizzle } from "@/db";
import { firstRun } from "@/lib/admin";
import { enabledProviders } from "@/lib/auth";
import { env } from "@/lib/env";
import { inviteId, invitePath } from "@/lib/invite-link";
import { loginForOAuth, oauthQuery, oauthReturn } from "@/lib/oauth-return";
import { getSession } from "@/lib/session";
import { setupTrouble, signUpOpen } from "@/lib/sign-up-rules";
import { invitedAddress } from "@/lib/teams";
import { humanCheckFrame } from "@/lib/turnstile";

export const metadata: Metadata = {
  title: "Create an account",
  robots: { index: false, follow: false },
};

/**
 * Sign-up. On a server with no account yet it makes the first one, the
 * admin's. After that it takes whoever the signup setting lets in: anyone
 * when it is open, else only an invited address, which the form for an
 * invitation fills in.
 */
export default async function SignupPage(props: PageProps<"/signup">) {
  const [session, searchParams] = await Promise.all([
    getSession(),
    props.searchParams,
  ]);
  const invite = inviteId(searchParams.invite);
  // An app's consent page sent the visitor here through the login page.
  // An invitation wins over it, as on the login page.
  const oauth = invite ? null : oauthReturn(searchParams.oauth);
  if (session) redirect(invite ? invitePath(invite) : (oauth ?? "/app"));
  const db = getDrizzle();
  const first = firstRun(db);
  const invitedEmail = invite
    ? // eslint-disable-next-line react-hooks/purity
      invitedAddress(db, invite, Date.now())
    : "";
  const loginHref = invite
    ? `/login?invite=${invite}`
    : oauth
      ? loginForOAuth(oauthQuery(oauth))
      : "/login";
  const trouble = setupTrouble(db);
  if (trouble)
    return (
      <>
        <h1 className="display-sm text-[2.4rem]">Make the admin account</h1>
        <p className="text-muted mt-3 text-[15px] leading-relaxed">{trouble}</p>
      </>
    );
  if (!invite && !signUpOpen(db))
    return (
      <>
        <h1 className="display-sm text-[2.4rem]">Create an account</h1>
        <p className="text-muted mt-3 text-[15px] leading-relaxed">
          This server takes new accounts by invitation only. Ask someone on your
          team to invite your address, then open the link in the invitation.
        </p>
        <p className="text-muted mt-8 text-[14px]">
          Already have an account?{" "}
          <Link href={loginHref} className="link">
            Log in
          </Link>
        </p>
      </>
    );
  return (
    <>
      <h1 className="display-sm text-[2.4rem]">
        {first ? "Make the admin account" : "Create an account"}
      </h1>
      {first && (
        <p className="text-muted mt-3 text-[15px] leading-relaxed">
          This server has no accounts yet. The first one is its admin, who sees
          the server&apos;s settings and its probers.
        </p>
      )}
      <SignupForm
        providers={enabledProviders()}
        mail={env.smtp !== undefined}
        humanCheck={humanCheckFrame()}
        invite={invite}
        oauth={oauth}
        email={invitedEmail}
      />
      {!first && (
        <p className="text-muted mt-8 text-[14px]">
          Already have an account?{" "}
          <Link href={loginHref} className="link">
            Log in
          </Link>
        </p>
      )}
    </>
  );
}
