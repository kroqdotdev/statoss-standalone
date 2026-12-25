import type { Metadata } from "next";
import Link from "next/link";
import { getDrizzle } from "@/db";
import { SignOutButton } from "@/components/app/SignOutButton";
import { env } from "@/lib/env";
import { inviteId } from "@/lib/invite-link";
import { getSession } from "@/lib/session";
import { setting } from "@/lib/settings";
import { invitationById } from "@/lib/teams";
import { acceptInvite, declineInvite } from "./actions";

export const metadata: Metadata = {
  title: "Team invitation",
  robots: { index: false, follow: false },
};

const FAILURES: Record<string, string> = {
  full: "The team is full. Ask its owner.",
  unverified: "Confirm your email address first, then open this link again.",
  gone: "The invitation has expired or was cancelled. Ask for a new one.",
  member: "You are on the team already.",
  other: "Joining did not go through. Try again.",
};

export default async function InvitePage(props: PageProps<"/invite/[id]">) {
  const [{ id: raw }, searchParams, session] = await Promise.all([
    props.params,
    props.searchParams,
    getSession(),
  ]);
  const id = inviteId(raw);
  // eslint-disable-next-line react-hooks/purity
  const now = Date.now();
  const invite = id ? invitationById(getDrizzle(), id, now) : undefined;

  if (!invite || !invite.open)
    return (
      <>
        <h1 className="display-sm text-[2.4rem]">Invitation</h1>
        <p className="text-muted mt-4 text-[15px] leading-relaxed">
          This invitation has expired, was cancelled or was already used. Ask
          for a new one.
        </p>
        <p className="mt-6 text-[14.5px]">
          <Link href={session ? "/app" : "/login"} className="link">
            {session ? "Open the dashboard" : "Log in"}
          </Link>
        </p>
      </>
    );

  const as = invite.role === "admin" ? "an admin" : "a member";
  const heading = (
    <>
      <h1 className="display-sm text-[2.4rem]">Join {invite.teamName}</h1>
      <p className="text-muted mt-4 text-[15px] leading-relaxed">
        {invite.inviter} invited {invite.email} to the team {invite.teamName} on{" "}
        {setting("appName")}, as {as}.
      </p>
    </>
  );

  if (!session)
    return (
      <>
        {heading}
        <div className="mt-6 flex flex-wrap gap-3">
          <Link href={`/login?invite=${invite.id}`} className="btn-primary">
            Log in to join
          </Link>
          <Link href={`/signup?invite=${invite.id}`} className="btn-secondary">
            Create an account
          </Link>
        </div>
        <p className="text-muted mt-4 text-[13.5px]">
          Use {invite.email}.
          {env.smtp
            ? " An account made for it comes back here once the address is confirmed."
            : " An account made for it joins the team from here."}
        </p>
      </>
    );

  if (session.user.email.toLowerCase() !== invite.email.toLowerCase())
    return (
      <>
        {heading}
        <p className="mt-6 text-[14.5px] leading-relaxed">
          You are logged in as {session.user.email}. Sign out, then log in as{" "}
          {invite.email} to join.
        </p>
        <div className="mt-4">
          <SignOutButton />
        </div>
      </>
    );

  return (
    <>
      {heading}
      {typeof searchParams.failed === "string" && (
        <p role="alert" className="text-fail mt-4 text-[14px]">
          {FAILURES[searchParams.failed] ?? FAILURES.other}
        </p>
      )}
      <div className="mt-6 flex flex-wrap gap-3">
        <form action={acceptInvite}>
          <input type="hidden" name="invitationId" value={invite.id} />
          <button type="submit" className="btn-primary">
            Join the team
          </button>
        </form>
        <form action={declineInvite}>
          <input type="hidden" name="invitationId" value={invite.id} />
          <button type="submit" className="btn-secondary">
            Decline
          </button>
        </form>
      </div>
    </>
  );
}
