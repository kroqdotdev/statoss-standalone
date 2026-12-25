import {
  apiJson,
  authenticate,
  callerPages,
  handle,
  pageResource,
  readJson,
} from "@/lib/api";
import { createPageFor } from "@/lib/api-pages";

export const dynamic = "force-dynamic";

export function GET(request: Request) {
  return handle(() => {
    const caller = authenticate(request);
    return apiJson({ pages: callerPages(caller).map(pageResource) });
  });
}

/**
 * Makes a page, and its first monitor when `url` is given. Only a key for
 * every page makes one, within the plan's pages.
 */
export function POST(request: Request) {
  return handle(async () => {
    const caller = authenticate(request);
    const body = await readJson(request);
    return apiJson(createPageFor(caller, request, body), 201);
  });
}
