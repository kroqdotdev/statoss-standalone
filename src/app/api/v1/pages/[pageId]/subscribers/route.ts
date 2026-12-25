import { getDrizzle } from "@/db";
import { apiJson, authenticate, handle, readJson } from "@/lib/api";
import {
  addSubscriberFor,
  listSubscribers,
  subscriberQuery,
} from "@/lib/api-account";

export const dynamic = "force-dynamic";

type Ctx = RouteContext<"/api/v1/pages/[pageId]/subscribers">;

/** The page's subscribers, newest first; ?limit=, ?cursor=, ?kind= and ?status=. */
export function GET(request: Request, props: Ctx) {
  return handle(async () => {
    const caller = authenticate(request);
    const { pageId } = await props.params;
    return apiJson(
      listSubscribers(getDrizzle(), caller, pageId, subscriberQuery(request)),
    );
  });
}

/**
 * Adds a subscriber: {"email": "..."}, which gets the confirmation mail and is
 * not subscribed until it is opened, or {"url": "https://..."} for a webhook.
 */
export function POST(request: Request, props: Ctx) {
  return handle(async () => {
    const caller = authenticate(request);
    const { pageId } = await props.params;
    const body = await readJson(request);
    const result = await addSubscriberFor(
      getDrizzle(),
      caller,
      request,
      pageId,
      body,
      Date.now(),
    );
    return apiJson(result, result.created ? 201 : 200);
  });
}
