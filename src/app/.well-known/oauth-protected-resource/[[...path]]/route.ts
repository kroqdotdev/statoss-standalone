import { protectedResourceMetadata } from "@/lib/oauth";
import { metadataJson, preflight } from "@/lib/oauth-http";

export const dynamic = "force-dynamic";

/**
 * Protected resource metadata (RFC 9728): at the root for the whole API,
 * and with the address appended for each MCP address and /api/v1, e.g.
 * /.well-known/oauth-protected-resource/api/v1/mcp/read.
 */
export async function GET(
  _request: Request,
  props: RouteContext<"/.well-known/oauth-protected-resource/[[...path]]">,
) {
  const { path } = await props.params;
  const metadata = protectedResourceMetadata(
    path && path.length > 0 ? `/${path.join("/")}` : "",
  );
  if (!metadata)
    return Response.json(
      { error: "not_found" },
      { status: 404, headers: { "cache-control": "no-store" } },
    );
  return metadataJson(metadata);
}

export const OPTIONS = preflight;
