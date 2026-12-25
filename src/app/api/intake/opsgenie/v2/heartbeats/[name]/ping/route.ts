import { opsgeniePing } from "@/lib/intake-routes";

export const dynamic = "force-dynamic";

/** Opsgenie's heartbeat ping, served at api.<root>/v2/heartbeats/{name}/ping. */
async function handle(
  request: Request,
  props: RouteContext<"/api/intake/opsgenie/v2/heartbeats/[name]/ping">,
) {
  const { name } = await props.params;
  return opsgeniePing(request, name);
}

export const GET = handle;
export const POST = handle;
export const PUT = handle;
export const PATCH = handle;
