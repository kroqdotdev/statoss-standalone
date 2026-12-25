import { opsgenieGet } from "@/lib/intake-routes";

export const dynamic = "force-dynamic";

/** Opsgenie's get alert, served at api.<root>/v2/alerts/{identifier}. */
export async function GET(
  request: Request,
  props: RouteContext<"/api/intake/opsgenie/v2/alerts/[identifier]">,
) {
  const { identifier } = await props.params;
  return opsgenieGet(request, identifier);
}
