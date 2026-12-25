import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { POST as assemble } from "@/app/api/0/organizations/[org]/artifactbundle/assemble/route";
import {
  GET as chunkOptions,
  POST as chunkUpload,
} from "@/app/api/0/organizations/[org]/chunk-upload/route";
import { POST as deploys } from "@/app/api/0/organizations/[org]/releases/[version]/deploys/route";
import { PUT as finalizeAny } from "@/app/api/0/organizations/[org]/releases/[version]/route";
import { POST as releasesAny } from "@/app/api/0/organizations/[org]/releases/route";
import { PUT as finalize } from "@/app/api/0/projects/[org]/[project]/releases/[version]/route";
import { POST as releases } from "@/app/api/0/projects/[org]/[project]/releases/route";
import { POST as apply } from "@/app/api/v1/apps/[app]/schema/apply/route";
import { POST as plan } from "@/app/api/v1/apps/[app]/schema/plan/route";
import { GET as schema } from "@/app/api/v1/apps/[app]/schema/route";
import { GET as apps } from "@/app/api/v1/apps/route";
import { POST as comment } from "@/app/api/v1/issues/[issueId]/comments/route";
import {
  GET as issue,
  PATCH as patchIssue,
} from "@/app/api/v1/issues/[issueId]/route";
import { GET as issues, PATCH as patchIssues } from "@/app/api/v1/issues/route";
import type { Fetch } from "../src/http.ts";

/**
 * StatOSS's own route handlers, reached by a fetch that never leaves the
 * process: each request goes to the handler its method and path name, as
 * Next routes it, with the path's parameters decoded. /api/v1 paths take
 * no trailing slash (the proxy redirects one away); /api/0 paths end in
 * one, as sentry-cli sends them.
 */

type Handler = (
  request: Request,
  ctx: { params: Promise<Record<string, string>> },
) => Promise<Response> | Response;

const ROUTES: Array<[string, string, Handler]> = [
  ["GET", "/api/v1/apps", apps as Handler],
  ["GET", "/api/v1/apps/:app/schema", schema as Handler],
  ["POST", "/api/v1/apps/:app/schema/plan", plan as Handler],
  ["POST", "/api/v1/apps/:app/schema/apply", apply as Handler],
  ["GET", "/api/v1/issues", issues as Handler],
  ["PATCH", "/api/v1/issues", patchIssues as Handler],
  ["GET", "/api/v1/issues/:issueId", issue as Handler],
  ["PATCH", "/api/v1/issues/:issueId", patchIssue as Handler],
  ["POST", "/api/v1/issues/:issueId/comments", comment as Handler],
  ["GET", "/api/0/organizations/:org/chunk-upload/", chunkOptions as Handler],
  ["POST", "/api/0/organizations/:org/chunk-upload/", chunkUpload as Handler],
  [
    "POST",
    "/api/0/organizations/:org/artifactbundle/assemble/",
    assemble as Handler,
  ],
  ["POST", "/api/0/organizations/:org/releases/", releasesAny as Handler],
  [
    "PUT",
    "/api/0/organizations/:org/releases/:version/",
    finalizeAny as Handler,
  ],
  [
    "POST",
    "/api/0/organizations/:org/releases/:version/deploys/",
    deploys as Handler,
  ],
  ["POST", "/api/0/projects/:org/:project/releases/", releases as Handler],
  [
    "PUT",
    "/api/0/projects/:org/:project/releases/:version/",
    finalize as Handler,
  ],
];

function match(pattern: string, path: string): Record<string, string> | null {
  const want = pattern.split("/");
  const have = path.split("/");
  if (want.length !== have.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < want.length; i++) {
    if (want[i].startsWith(":")) {
      if (have[i] === "") return null;
      params[want[i].slice(1)] = decodeURIComponent(have[i]);
    } else if (want[i] !== have[i]) return null;
  }
  return params;
}

export interface Routed {
  fetch: Fetch;
  /** Every request, as "METHOD path". */
  calls: string[];
}

export function routedFetch(): Routed {
  const calls: string[] = [];
  const fetch: Fetch = async (input, init) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    calls.push(`${request.method} ${path}`);
    for (const [method, pattern, handler] of ROUTES) {
      if (method !== request.method) continue;
      const params = match(pattern, path);
      if (params) return handler(request, { params: Promise.resolve(params) });
    }
    return new Response("<html>Not found</html>", { status: 404 });
  };
  return { fetch, calls };
}

/** The same routes over HTTP on 127.0.0.1, for the CLI run as a process. */
export async function serve(
  fetch: Fetch,
): Promise<{ url: string; close(): Promise<void> }> {
  const server = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on("data", (c: Buffer) => parts.push(c));
    req.on("end", async () => {
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers))
        if (typeof v === "string") headers.set(k, v);
      const body = Buffer.concat(parts);
      const answer = await fetch(`http://127.0.0.1${req.url}`, {
        method: req.method,
        headers,
        body: body.length > 0 ? body : undefined,
      });
      res.writeHead(answer.status, Object.fromEntries(answer.headers));
      res.end(Buffer.from(await answer.arrayBuffer()));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((done) => {
        server.close(() => done());
      }),
  };
}
