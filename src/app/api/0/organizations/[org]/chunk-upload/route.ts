import { getDrizzle } from "@/db";
import { env } from "@/lib/env";
import {
  chunkOptions,
  handleSentry,
  keepChunks,
  REQUEST_MAX,
  sentryCaller,
  sentryError,
  sentryJson,
} from "@/lib/sentry-api";

/** sentry-cli's upload options, then its chunks. */

function uploadUrl(org: string): string {
  return `${env.appUrl.replace(/\/$/, "")}/api/0/organizations/${encodeURIComponent(org)}/chunk-upload/`;
}

export function GET(
  request: Request,
  ctx: RouteContext<"/api/0/organizations/[org]/chunk-upload">,
) {
  return handleSentry(async () => {
    sentryCaller(request, false);
    const { org } = await ctx.params;
    // The database must be readable; nothing else is read here.
    getDrizzle();
    return sentryJson(chunkOptions(uploadUrl(org)));
  });
}

export function POST(
  request: Request,
  ctx: RouteContext<"/api/0/organizations/[org]/chunk-upload">,
) {
  return handleSentry(async () => {
    const caller = sentryCaller(request, true);
    await ctx.params;
    const length = Number(request.headers.get("content-length") ?? 0);
    if (length > REQUEST_MAX + 1024 * 1024)
      return sentryError(413, "The upload is larger than one request may be.");
    let form: FormData;
    try {
      form = await request.formData();
    } catch {
      return sentryError(400, "Send the chunks as multipart form data.");
    }
    const files: Array<{ name: string; data: Buffer }> = [];
    let bytes = 0;
    for (const value of form.values()) {
      if (typeof value === "string") continue;
      const data = Buffer.from(await value.arrayBuffer());
      bytes += data.length;
      if (bytes > REQUEST_MAX + 1024 * 1024)
        return sentryError(
          413,
          "The upload is larger than one request may be.",
        );
      files.push({ name: value.name, data });
    }
    keepChunks(caller.userId, files, Date.now());
    return sentryJson({});
  });
}
