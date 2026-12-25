import { getDrizzle } from "@/db";
import { apiJson, authenticate, handle, readJson } from "@/lib/api";
import { addDestinationFor, listDestinations } from "@/lib/api-account";

export const dynamic = "force-dynamic";

/** The account's alert destinations, oldest first, with the pages that send to each. */
export function GET(request: Request) {
  return handle(() =>
    apiJson(listDestinations(getDrizzle(), authenticate(request))),
  );
}

/**
 * Adds a destination: {"kind": "slack", "target": "https://hooks.slack.com/...",
 * "pageIds": ["..."]}. An email address waits for the link mailed to it.
 */
export function POST(request: Request) {
  return handle(async () => {
    const caller = authenticate(request);
    const body = await readJson(request);
    const result = await addDestinationFor(
      getDrizzle(),
      caller,
      request,
      body,
      Date.now(),
    );
    return apiJson(result, result.created ? 201 : 200);
  });
}
