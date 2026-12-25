import { createHash, timingSafeEqual } from "node:crypto";
import { getDrizzle } from "@/db";
import { POST as postWithKey } from "@/app/api/v1/pages/[pageId]/deploys/route";
import { deployResource } from "@/lib/api";
import { bumpDataVersion } from "@/lib/data-version";
import { listDeploys, recordDeploy } from "@/lib/deploys";
import { env } from "@/lib/env";
import { isLocked, requestUnlocked } from "@/lib/page-access";
import { hostContext } from "@/lib/status-page-host";

export const dynamic = "force-dynamic";

/**
 * Deploy markers at the page's own address, where the YAML-configured
 * StatOSS took them before the API existed: GET lists the page's latest,
 * POST marks one. POST takes an API key with write access, as
 * /api/v1/pages/{pageId}/deploys does, or the DEPLOY_TOKEN an older
 * install's CI still sends.
 */
type Context = { params: Promise<{ host: string }> };

function json(status: number, body: unknown): Response {
  return Response.json(body, {
    status,
    headers: { "cache-control": "no-store" },
  });
}

export async function GET(request: Request, props: Context) {
  const { page } = hostContext((await props.params).host);
  if (!page) return json(404, { error: "Not found." });
  if (!requestUnlocked(page, request)) return json(403, { error: "Locked." });
  return Response.json(
    { deploys: listDeploys(getDrizzle(), page.id).map(deployResource) },
    {
      headers: {
        "access-control-allow-origin": "*",
        "cache-control": isLocked(page)
          ? "private, no-store"
          : "public, max-age=60",
      },
    },
  );
}

export async function POST(request: Request, props: Context) {
  const { page } = hostContext((await props.params).host);
  if (!page) return json(404, { error: "Not found." });
  if (!deployToken(request))
    return postWithKey(request, {
      params: Promise.resolve({ pageId: page.id }),
    });
  const body: Record<string, unknown> = await request
    .json()
    .then((b: unknown) =>
      typeof b === "object" && b !== null ? (b as Record<string, unknown>) : {},
    )
    .catch(() => ({}));
  const text = (v: unknown) =>
    v === undefined || v === null ? null : String(v);
  const at = body.at === undefined ? NaN : new Date(String(body.at)).getTime();
  const result = recordDeploy(
    getDrizzle(),
    page.id,
    {
      version: String(body.version ?? ""),
      url: text(body.url),
      note: text(body.note),
      ts: Number.isFinite(at) ? at : null,
      monitorIds: [],
    },
    Date.now(),
  );
  if ("error" in result) return json(400, { error: result.error });
  bumpDataVersion();
  return json(201, { deploy: deployResource(result.deploy) });
}

/** Whether the request carries DEPLOY_TOKEN, when one is set. */
function deployToken(request: Request): boolean {
  const token = env.deployToken;
  const given = /^Bearer\s+(\S+)$/i.exec(
    request.headers.get("authorization") ?? "",
  )?.[1];
  if (!token || !given) return false;
  const digest = (v: string) => createHash("sha256").update(v).digest();
  return timingSafeEqual(digest(token), digest(given));
}
