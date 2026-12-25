import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { LoginForm } from "@/components/auth/LoginForm";
import { getDrizzle } from "@/db";
import { enabledProviders } from "@/lib/auth";
import { inviteId, invitePath } from "@/lib/invite-link";
import { oauthReturn, signupForOAuth, oauthQuery } from "@/lib/oauth-return";
import { firstRun } from "@/lib/admin";
import { env } from "@/lib/env";
import { getSession } from "@/lib/session";
import { signUpOpen } from "@/lib/sign-up-rules";
import { anyActiveConnection } from "@/lib/sso";

export const metadata: Metadata = {
  title: "Log in",
  robots: { index: false, follow: false },
};

const NOTICES: Record<string, string> = {
  reset: "Your password is changed. Log in with the new one.",
  TOKEN_EXPIRED: "That confirmation link has expired. Log in to get a new one.",
  INVALID_TOKEN:
    "That confirmation link is not valid. Log in to get a new one.",
  verified: "Your email is confirmed.",
  deleted: "Your account is deleted.",
  social:
    "That sign-in did not go through. Try again, or log in with your email.",
};

export default async function LoginPage(props: PageProps<"/login">) {
  const [session, searchParams] = await Promise.all([
    getSession(),
    props.searchParams,
  ]);
  const invite = inviteId(searchParams.invite);
  // An app's consent page sent the visitor here to sign in first.
  const oauth = oauthReturn(searchParams.oauth);
  if (session && invite) redirect(invitePath(invite));
  if (session && oauth) redirect(oauth);
  if (session) redirect("/app");
  const db = getDrizzle();
  // Nobody to log in as yet: the first account is made first.
  if (firstRun(db)) redirect(invite ? `/signup?invite=${invite}` : "/signup");
  // A refused OAuth sign-in comes back as ?error=social&error=<provider's code>,
  // which Next reads as an array; the first value is ours.
  const first = (v: string | string[] | undefined) =>
    Array.isArray(v) ? v[0] : v;
  const key = [first(searchParams.error), first(searchParams.notice)].find(
    (v): v is string => typeof v === "string",
  );
  return (
    <>
      <h1 className="display-sm text-[2.4rem]">Log in</h1>
      {key && NOTICES[key] && (
        <p
          role="status"
          className="bg-bg-sunken text-ink mt-4 rounded-lg px-3 py-2 text-[13.5px]"
        >
          {NOTICES[key]}
        </p>
      )}
      <LoginForm
        providers={enabledProviders()}
        mail={env.smtp !== undefined}
        invite={invite}
        oauth={invite ? null : oauth}
      />
      {anyActiveConnection(db) && (
        <p className="mt-4 text-[14px]">
          <Link href="/login/sso" className="link">
            Sign in with single sign-on
          </Link>
        </p>
      )}
      {(invite || signUpOpen(db)) && (
        <p className="text-muted mt-8 text-[14px]">
          New here?{" "}
          <Link
            href={
              invite
                ? `/signup?invite=${invite}`
                : oauth
                  ? signupForOAuth(oauthQuery(oauth))
                  : "/signup"
            }
            className="link"
          >
            Create an account
          </Link>
        </p>
      )}
    </>
  );
}
