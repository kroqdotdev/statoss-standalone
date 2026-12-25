import { keyedMcp } from "@/lib/mcp-addresses";

export const dynamic = "force-dynamic";

/** The keyed MCP endpoint with only the tools that read, whatever the credential. */
export function POST(request: Request) {
  return keyedMcp(request, { kind: "read" });
}
