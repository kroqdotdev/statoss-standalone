import { getDrizzle } from "@/db";
import { actByEmail, actView, type ActView } from "@/lib/alert-acts";
import { env } from "@/lib/env";
import { plainPage } from "@/lib/plain-page";

export const dynamic = "force-dynamic";

const GONE = {
  title: "This link is no longer valid",
  body: "Links in alert emails work for a week. Open the alert in the dashboard instead.",
  token: null,
};

/** The alert in the dashboard, for whoever is signed in there. */
function open(view: ActView) {
  return {
    href: `${env.appUrl.replace(/\/$/, "")}/app/${view.alert.pageId}/alerts/${view.alert.id}`,
    text: "Open the alert",
  };
}

function done(view: ActView): string {
  return view.alert.status === "resolved"
    ? `It was resolved${view.alert.resolvedBy ? ` by ${view.alert.resolvedBy}` : ""}.`
    : `It was acknowledged${view.alert.acknowledgedBy ? ` by ${view.alert.acknowledgedBy}` : ""}.`;
}

/**
 * The Acknowledge and Resolve links in an alert email. GET shows the
 * alert and a button, since mail scanners follow links; the button POSTs
 * and the alert changes.
 */
async function handle(
  request: Request,
  props: RouteContext<"/alerts/act/[token]">,
): Promise<Response> {
  const { token } = await props.params;
  const db = getDrizzle();
  const now = Date.now();
  if (request.method !== "POST") {
    const view = actView(db, token, now);
    if (!view) return plainPage(GONE, 404);
    const verb = view.act === "acknowledge" ? "Acknowledge" : "Resolve";
    const past =
      (view.act === "acknowledge" && view.alert.status !== "triggered") ||
      view.alert.status === "resolved";
    return plainPage(
      past
        ? {
            title: `${view.page}: ${view.alert.summary}`,
            body: done(view),
            token: null,
            link: open(view),
          }
        : {
            title: `${verb} alert #${view.alert.number}?`,
            body: `${view.page}: ${view.alert.summary}`,
            token,
            button: verb,
          },
      200,
    );
  }
  const result = actByEmail(db, token, now);
  if (!result) return plainPage(GONE, 404);
  const { view, changed } = result;
  return plainPage(
    {
      title: changed
        ? view.act === "acknowledge"
          ? "Acknowledged"
          : "Resolved"
        : `${view.page}: ${view.alert.summary}`,
      body: changed
        ? `Alert #${view.alert.number} on ${view.page}: ${view.alert.summary}`
        : done(view),
      token: null,
      link: open(view),
    },
    200,
  );
}

export const GET = handle;
export const POST = handle;
