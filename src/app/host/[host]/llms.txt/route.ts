import { env } from "@/lib/env";
import { installationLlms } from "@/lib/help-index";
import { llmsResponse } from "@/lib/page-routes";
import { APP_HOST, hostContext } from "@/lib/status-page-host";

export const dynamic = "force-dynamic";

async function handle(
  request: Request,
  props: RouteContext<"/host/[host]/llms.txt">,
) {
  const host = (await props.params).host.toLowerCase();
  const ctx = hostContext(host);
  // The app's own address without a front page describes the installation.
  if (!ctx.page && host === APP_HOST)
    return new Response(installationLlms(env.appUrl.replace(/\/+$/, "")), {
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "public, max-age=300",
      },
    });
  return llmsResponse(ctx, request);
}

export const GET = handle;
