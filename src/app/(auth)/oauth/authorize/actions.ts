"use server";

import { notFound, redirect } from "next/navigation";
import { getDrizzle } from "@/db";
import type { OAuthScope } from "@/db/schema";
import { teamApp } from "@/lib/apps";
import { audit } from "@/lib/audit";
import {
  clientRedirect,
  describeClient,
  issueCode,
  readAuthorizeRequest,
  type AuthorizeRequest,
} from "@/lib/oauth";
import { AUTHORIZE_PATH, loginForOAuth } from "@/lib/oauth-return";
import { getSession } from "@/lib/session";
import { canManage, teamsOf } from "@/lib/teams";

/**
 * What the person picked, held to what they may pick: a team they are on,
 * write only where they manage and only when the client asked for it, an
 * app of that team. Undefined for anything the page could not have sent.
 */
function approval(
  personId: string,
  request: AuthorizeRequest,
  formData: FormData,
): { teamId: string; scope: OAuthScope; appId: string | null } | undefined {
  const db = getDrizzle();
  const team = teamsOf(db, personId).find(
    (t) => t.id === String(formData.get("teamId") ?? ""),
  );
  if (!team) return undefined;
  const scope = formData.get("scope");
  if (scope !== "read" && scope !== "read write") return undefined;
  if (scope === "read write" && (request.scope !== scope || !canManage(team)))
    return undefined;
  const appId = String(formData.get("appId") ?? "");
  if (appId === "") return { teamId: team.id, scope, appId: null };
  if (!teamApp(db, team.id, appId)) return undefined;
  return { teamId: team.id, scope, appId };
}

/**
 * The consent page's answer: a code back to the client when the person
 * allows, access_denied when they do not. Either way with the issuer.
 */
export async function decideOAuth(formData: FormData): Promise<void> {
  const query = String(formData.get("request") ?? "");
  const session = await getSession();
  if (!session) redirect(loginForOAuth(query));
  const db = getDrizzle();
  const now = Date.now();
  const read = await readAuthorizeRequest(db, new URLSearchParams(query), now);
  if ("fatal" in read) redirect(`${AUTHORIZE_PATH}?${query}`);
  if ("redirect" in read) redirect(read.redirect);
  const request = read.request;
  const back = (params: Record<string, string>) =>
    clientRedirect(request.redirectUri, { ...params, state: request.state });
  if (formData.get("decision") !== "allow")
    redirect(
      back({ error: "access_denied", error_description: "Not allowed." }),
    );
  const decided = approval(session.user.id, request, formData);
  if (!decided) notFound();
  const code = issueCode(
    db,
    request,
    { userId: session.user.id, ...decided },
    now,
  );
  await audit(
    decided.teamId,
    session.user,
    "oauth.granted",
    {
      type: "oauth-client",
      id: request.client.id,
      label: describeClient(request.client).name,
    },
    decided.scope === "read write" ? "read and write" : "read",
  );
  redirect(back({ code }));
}
