import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { OAuthConsent, type ConsentTeam } from "@/components/auth/OAuthConsent";
import { getDrizzle } from "@/db";
import { teamApps } from "@/lib/apps";
import { describeClient, readAuthorizeRequest } from "@/lib/oauth";
import { loginForOAuth } from "@/lib/oauth-return";
import { getSession } from "@/lib/session";
import { activeTeam, canManage, teamsOf } from "@/lib/teams";
import { decideOAuth } from "./actions";

export const metadata: Metadata = {
  title: "Connect an app",
  robots: { index: false, follow: false },
};

/** The request's query as it came, repeated parameters and all. */
function queryOf(
  searchParams: Record<string, string | string[] | undefined>,
): URLSearchParams {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(searchParams))
    for (const one of Array.isArray(v) ? v : v === undefined ? [] : [v])
      params.append(k, one);
  return params;
}

const LOOPBACK = new Set(["127.0.0.1", "[::1]", "localhost"]);

/**
 * The OAuth consent page: who asks, where it sends the person back, and
 * what they allow it (a team, read or read and write, optionally one app).
 * Signed out, the person signs in first and comes back here.
 */
export default async function AuthorizePage(
  props: PageProps<"/oauth/authorize">,
) {
  const [searchParams, session] = await Promise.all([
    props.searchParams,
    getSession(),
  ]);
  const params = queryOf(searchParams);
  const query = params.toString();
  if (!session) redirect(loginForOAuth(query));
  const db = getDrizzle();
  // eslint-disable-next-line react-hooks/purity
  const read = await readAuthorizeRequest(db, params, Date.now());
  // A request the client got wrong goes back to it, but only when the
  // person says so: anyone can register an address (OAuth 2.1, 7.12.2).
  if ("redirect" in read) {
    const back = new URL(read.redirect);
    return (
      <>
        <h1 className="display-sm text-[2.4rem]">Connect an app</h1>
        <p role="alert" className="text-muted mt-4 text-[15px] leading-relaxed">
          {back.searchParams.get("error_description")}
        </p>
        <a href={read.redirect} className="btn-secondary mt-6 inline-block">
          Back to {back.host}
        </a>
      </>
    );
  }
  if ("fatal" in read)
    return (
      <>
        <h1 className="display-sm text-[2.4rem]">Connect an app</h1>
        <p role="alert" className="text-muted mt-4 text-[15px] leading-relaxed">
          {read.fatal}
        </p>
      </>
    );
  const { request } = read;
  const client = describeClient(request.client);
  const back = new URL(request.redirectUri);
  const local = LOOPBACK.has(back.hostname.toLowerCase());
  // Someone who has just signed up has their own team from the sign-up
  // itself; this makes it if that step was missed, so there is one to pick.
  activeTeam(db, session.user, null);
  const teams: ConsentTeam[] = teamsOf(db, session.user.id).map((t) => ({
    id: t.id,
    name: t.name,
    manage: canManage(t),
    apps: teamApps(db, t.id).map((a) => ({ id: a.id, name: a.name })),
  }));
  return (
    <>
      <h1 className="display-sm text-[2.4rem]">Connect {client.name}</h1>
      {client.host && (
        <p className="text-muted mt-2 text-[14.5px]">{client.host}</p>
      )}
      <dl className="mt-5 text-[14.5px]">
        <dt className="label">Sends you back to</dt>
        <dd>
          {back.host}
          {local && <span className="text-muted">, on this computer</span>}
        </dd>
      </dl>
      <OAuthConsent
        request={query}
        teams={teams}
        askedWrite={request.scope === "read write"}
        action={decideOAuth}
      />
      <p className="text-muted mt-6 text-[13px]">
        Signed in as {session.user.email}.
      </p>
    </>
  );
}
