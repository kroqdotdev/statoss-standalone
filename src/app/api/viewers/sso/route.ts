import { getDrizzle } from "@/db";
import { auth } from "@/lib/auth";
import { env } from "@/lib/env";
import { pageHref } from "@/lib/page-routes";
import { teamProvider } from "@/lib/sso";
import {
  newViewerSsoNonce,
  privatePageById,
  viewerBase,
  viewerSsoCookie,
} from "@/lib/viewer-sso";

export const dynamic = "force-dynamic";

/**
 * From a private page's sign-in screen to the team's identity provider.
 * Where the viewer came from and what they asked for ride along to
 * ./back, which hands them over to the page.
 */
export async function GET(request: Request): Promise<Response> {
  const app = env.appUrl.replace(/\/$/, "");
  const params = new URL(request.url).searchParams;
  const db = getDrizzle();
  const page = privatePageById(db, params.get("page"));
  const from = page ? viewerBase(page, params.get("from")) : null;
  if (!page || !from) return Response.redirect(app, 303);
  const provider = teamProvider(db, page.userId);
  if (provider?.status !== "active")
    return Response.redirect(pageHref(from, "viewer=sso"), 303);
  const nonce = newViewerSsoNonce();
  const back = new URLSearchParams({ page: page.id, from, nonce });
  const next = params.get("next");
  if (next) back.set("next", next);
  const res = await auth.api.signInSSO({
    body: {
      providerId: provider.providerId,
      callbackURL: `/api/viewers/sso/back?${back}`,
      errorCallbackURL: `/api/viewers/sso/back?${back}&failed=1`,
    },
    headers: request.headers,
    asResponse: true,
  });
  const body = (await res.json().catch(() => null)) as { url?: string } | null;
  if (!res.ok || !body?.url)
    return Response.redirect(pageHref(from, "viewer=sso"), 303);
  const headers = new Headers({
    location: body.url,
    "cache-control": "no-store",
  });
  for (const cookie of res.headers.getSetCookie())
    headers.append("set-cookie", cookie);
  headers.append("set-cookie", viewerSsoCookie(nonce, app.startsWith("https")));
  return new Response(null, { status: 303, headers });
}
