import { undiciAgent } from "../../prober/agent.mjs";
import { resolvePublicUrl } from "./net";

/**
 * A request from our servers to an address someone typed in (an alert
 * destination, a webhook subscriber, a vendor's status page). The host is
 * resolved once and refused when any of its addresses is private, and the
 * connection goes to the address the guard saw: a name that answers
 * differently when asked again cannot turn the request inward. Never
 * follows a redirect; a caller that follows one calls this for each hop.
 */
export async function fetchPublic(
  url: string,
  init: RequestInit,
): Promise<Response> {
  const lookup = await resolvePublicUrl(url);
  const agent = lookup ? undiciAgent({ connect: { lookup } }) : null;
  const res = await fetch(url, {
    ...init,
    redirect: "manual",
    ...(agent ? { dispatcher: agent } : {}),
  } as RequestInit);
  // Closes once the response has been read or dropped.
  if (agent) void agent.close().catch(() => {});
  return res;
}
