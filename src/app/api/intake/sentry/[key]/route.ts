import { sentryWebhook } from "@/lib/intake-routes";

export const dynamic = "force-dynamic";

/** Sentry's webhooks, served at api.<root>/sentry/{key}. */
export async function POST(
  request: Request,
  props: RouteContext<"/api/intake/sentry/[key]">,
) {
  const { key } = await props.params;
  return sentryWebhook(request, key);
}
