import { apiError } from "@/lib/api";
import { env } from "@/lib/env";

export const dynamic = "force-dynamic";

/**
 * Any path under /api/v1 that no route serves: a JSON 404 in the API's own
 * shape, naming the reference, instead of the site's HTML page. A route
 * that exists but not for the method still answers 405 from Next.
 */
function notFound(request: Request): Response {
  const path = new URL(request.url).pathname;
  return apiError(
    404,
    `No API route at ${path}. Every route is listed in ${env.appUrl}/api/v1/openapi.json.`,
    "not_found",
  );
}

export const GET = notFound;
export const POST = notFound;
export const PUT = notFound;
export const PATCH = notFound;
export const DELETE = notFound;
