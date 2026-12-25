import { DOCS_BLURBS, DOCS_GROUPS } from "@/components/docs/sections";

/**
 * /llms.txt on the app's own address when no status page is its front
 * page: what this installation is and where a program reads it from. The
 * docs are listed from the sidebar, so a new page shows up here too.
 */
export function installationLlms(base: string): string {
  const docs = DOCS_GROUPS.map(
    (group) =>
      `## ${group.title}\n\n${group.sections
        .map(
          (s) =>
            `- [${s.label}](${base}${s.href})${DOCS_BLURBS[s.href] ? `: ${DOCS_BLURBS[s.href]}` : ""}`,
        )
        .join("\n")}`,
  ).join("\n\n");
  return `# StatOSS

> A self-hosted StatOSS server: status pages, uptime checks from probers in several places, alerts, on-call, errors and logs. Open source under the MIT license, https://github.com/kroqdotdev/statoss-standalone.

- REST API: ${base}/api/v1 (OpenAPI 3.1 at ${base}/api/v1/openapi.json), with an API key from the dashboard's Settings, API keys.
- MCP endpoint with the same key: ${base}/api/v1/mcp; read-only: ${base}/api/v1/mcp/read.
- Every status page has its own llms.txt, status.json and read-only MCP endpoint next to it, at ${base}/s/<page address>/llms.txt.

${docs}
`;
}
