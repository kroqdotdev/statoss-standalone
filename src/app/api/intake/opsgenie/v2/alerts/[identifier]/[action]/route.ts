import { opsgenieAction, opsgenieUpdate } from "@/lib/intake-routes";

export const dynamic = "force-dynamic";

type Props =
  RouteContext<"/api/intake/opsgenie/v2/alerts/[identifier]/[action]">;

/**
 * Opsgenie's alert actions, served at api.<root>/v2/alerts/{identifier}/
 * acknowledge, unacknowledge, close and notes, and the message and
 * description updates.
 */
export async function POST(request: Request, props: Props) {
  const { identifier, action } = await props.params;
  return opsgenieAction(request, identifier, action);
}

export async function PUT(request: Request, props: Props) {
  const { identifier, action } = await props.params;
  return opsgenieUpdate(request, identifier, action);
}
