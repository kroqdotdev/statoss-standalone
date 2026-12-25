import { and, eq } from "drizzle-orm";
import { getDrizzle } from "@/db";
import { statusPage } from "@/db/schema";
import { env } from "@/lib/env";
import { hostOf, normalizeDomain, slugFromHost } from "@/lib/pages";
import { visiblePage } from "@/lib/page-visibility";

export const dynamic = "force-dynamic";

/**
 * Caddy calls this before issuing a certificate for a hostname it has not
 * seen (on-demand TLS, see /docs/domains). 200 means "that is one of ours",
 * anything else means no certificate. The yes is for the app's own host,
 * <slug>.<ROOT_DOMAIN> of a page that exists and a hostname saved on a
 * page, so a stranger aiming a domain at this server cannot make Caddy
 * request certificates for it.
 */
export function GET(request: Request) {
  // Caddy asks from inside the box with a plain request. Anything that came
  // through its proxy carries a Via header and is somebody else's, so it
  // learns nothing. (X-Forwarded-For is no use here: Next fills it in from
  // the socket address when it is missing, so it is never absent.)
  if (request.headers.get("via") !== null)
    return new Response("not found", { status: 404 });
  const raw = new URL(request.url).searchParams.get("domain");
  if (!raw) return new Response("missing domain", { status: 400 });
  return known(normalizeDomain(raw))
    ? new Response("ok", { status: 200 })
    : new Response("unknown domain", { status: 404 });
}

/** Whether this server serves the hostname. */
function known(domain: string): boolean {
  if (domain === hostOf(env.appHost)) return true;
  const slug = slugFromHost(domain);
  const page = getDrizzle()
    .select({ id: statusPage.id })
    .from(statusPage)
    .where(
      and(
        slug === null
          ? eq(statusPage.customDomain, domain)
          : eq(statusPage.slug, slug),
        visiblePage,
      ),
    )
    .get();
  return page !== undefined;
}
