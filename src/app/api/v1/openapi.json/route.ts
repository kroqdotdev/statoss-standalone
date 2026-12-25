import { openApiDocument } from "@/lib/openapi";

export const dynamic = "force-dynamic";

/** The API described in OpenAPI 3.1, for generators and the docs. Public. */
export function GET() {
  return Response.json(openApiDocument(), {
    headers: {
      "access-control-allow-origin": "*",
      "cache-control": "public, max-age=300",
    },
  });
}
