import { and, eq } from "drizzle-orm";
import { getDrizzle } from "@/db";
import { statusPage } from "@/db/schema";
import { visiblePage } from "@/lib/page-visibility";
import { env } from "@/lib/env";

export const dynamic = "force-dynamic";

/**
 * The frame the forms load Cloudflare Turnstile in. It lives on the app's
 * host, the one the widget is made for, so the check also works on status
 * pages served from a customer's domain. Invisible unless Cloudflare wants
 * a click; it tells the page when to show itself and hands over the token.
 * It answers only StatOSS's own pages: the app, the status page subdomains
 * and customers' confirmed domains, named by the Referer the browser
 * sends, and hands its token to that origin alone. Another site could
 * otherwise collect tokens from its own visitors and spend them on our
 * forms. A status page embedded in a customer's site still works: the
 * token goes to the status page, which the outer site cannot read.
 */
export function GET(request: Request): Response {
  const cfg = env.turnstile;
  if (!cfg) return new Response("Not found", { status: 404 });
  const parent = allowedParent(request.headers.get("referer"));
  if (!parent)
    return new Response("Not here", {
      status: 403,
      headers: { "cache-control": "no-store" },
    });
  const html = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta name="robots" content="noindex"><title>Check</title>
<style>html,body{margin:0;background:transparent;overflow:hidden}</style>
<div id="w"></div>
<script>
var parentOrigin = ${JSON.stringify(parent)};
var last = null;
function tell(type, token) { parent.postMessage({ source: "statoss-turnstile", type: type, token: token || null }, parentOrigin); }
window.addEventListener("message", function (e) {
  if (e.origin !== parentOrigin || !e.data || e.data.source !== "statoss-turnstile-page") return;
  if (last) tell("token", last);
});
function ready() {
  turnstile.render("#w", {
    sitekey: ${JSON.stringify(cfg.siteKey)},
    appearance: "interaction-only",
    theme: "auto",
    callback: function (t) { last = t; tell("token", t); },
    "expired-callback": function () { last = null; tell("expired"); },
    "error-callback": function () { last = null; tell("error"); },
    "before-interactive-callback": function () { tell("show"); },
    "after-interactive-callback": function () { tell("hide"); }
  });
}
</script>
<script src="https://challenges.cloudflare.com/turnstile/v0/api.js?onload=ready&render=explicit" async defer></script>
</html>`;
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

/** The framing page's origin, when it is one of ours. */
function allowedParent(referer: string | null): string | null {
  if (!referer) return null;
  let url: URL;
  try {
    url = new URL(referer);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  if (url.origin === new URL(env.appUrl).origin) return url.origin;
  if (url.protocol !== "https:") return null;
  const root = env.rootDomain;
  if (root && (host === root || host.endsWith(`.${root}`))) return url.origin;
  const page = getDrizzle()
    .select({ id: statusPage.id })
    .from(statusPage)
    .where(and(eq(statusPage.customDomain, host), visiblePage))
    .get();
  return page ? url.origin : null;
}
