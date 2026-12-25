import { randomBytes } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { baseUrl, Client, type Fetch } from "./http.ts";
import {
  chunkOptions,
  chunksOf,
  requestsOf,
  sha1,
  uploadBundle,
  type ChunkOptions,
} from "./upload.ts";

const OPTIONS: ChunkOptions = {
  chunkSize: 1024,
  chunksPerRequest: 2,
  maxFileSize: 64 * 1024,
  maxRequestSize: 9 * 1024,
  concurrency: 2,
  compression: ["gzip"],
};

/** A server that keeps chunks and answers assemble from `states`, then from what it has. */
function server(states: Array<Record<string, unknown>> = []) {
  const kept = new Map<string, Buffer>();
  const posts: string[][] = [];
  const assembles: Array<Record<string, unknown>> = [];
  const slept: number[] = [];
  const fetch: Fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/chunk-upload/") && init?.method === "POST") {
      const names: string[] = [];
      for (const value of (init.body as FormData).getAll("file")) {
        const file = value as File;
        const data = gunzipSync(Buffer.from(await file.arrayBuffer()));
        expect(sha1(data)).toBe(file.name);
        kept.set(file.name, data);
        names.push(file.name);
      }
      posts.push(names);
      return Response.json({});
    }
    if (url.pathname.endsWith("/artifactbundle/assemble/")) {
      const body = JSON.parse(String(init?.body)) as { chunks: string[] };
      assembles.push(body);
      const next = states.shift();
      if (next) return Response.json(next);
      const missing = body.chunks.filter((c) => !kept.has(c));
      return Response.json(
        missing.length > 0
          ? { state: "not_found", missingChunks: missing }
          : { state: "ok", missingChunks: [] },
      );
    }
    if (url.pathname.endsWith("/chunk-upload/"))
      return Response.json({
        url: "https://elsewhere.test/api/0/organizations/x/chunk-upload/",
        chunkSize: 1024,
        chunksPerRequest: 2,
        maxFileSize: 64 * 1024,
        maxRequestSize: 9 * 1024,
        concurrency: 2,
        hashAlgorithm: "sha1",
        compression: ["gzip"],
        accept: ["artifact_bundles", "release_files"],
      });
    return new Response("not found", { status: 404 });
  };
  const client = new Client({
    url: baseUrl("https://statoss.test", "--url"),
    key: "sk_x",
    fetch,
    sleep: async (ms) => {
      slept.push(ms);
    },
  });
  return { client, kept, posts, assembles, slept };
}

describe("uploading a bundle in chunks", () => {
  it("reads the server's options and keeps to them", async () => {
    const { client } = server();
    expect(await chunkOptions(client)).toEqual(OPTIONS);
  });

  it("sends the chunks assemble asks for, then assembles", async () => {
    const zip = randomBytes(5000);
    const s = server();
    await uploadBundle(s.client, OPTIONS, zip, {
      projects: ["web"],
      version: "v1",
      dist: "d",
    });
    const chunks = chunksOf(zip, 1024);
    expect(chunks).toHaveLength(5);
    expect(
      Buffer.concat(chunks.map((c) => s.kept.get(c.sha1)!)).equals(zip),
    ).toBe(true);
    // Two chunks a request at most.
    expect(s.posts.map((p) => p.length).sort()).toEqual([1, 2, 2]);
    expect(s.assembles).toHaveLength(2);
    expect(s.assembles[0]).toEqual({
      checksum: sha1(zip),
      chunks: chunks.map((c) => c.sha1),
      projects: ["web"],
      version: "v1",
      dist: "d",
    });
  });

  it("sends nothing for a bundle the server has, and waits while it assembles", async () => {
    const s = server([{ state: "ok", missingChunks: [] }]);
    await uploadBundle(s.client, OPTIONS, randomBytes(100), {
      projects: ["web"],
    });
    expect(s.posts).toEqual([]);
    const busy = server([
      { state: "created" },
      { state: "assembling" },
      { state: "ok" },
    ]);
    await uploadBundle(busy.client, OPTIONS, randomBytes(100), {
      projects: ["web"],
    });
    expect(busy.slept).toEqual([1000, 2000]);
  });

  it("says why the server would not store it", async () => {
    const s = server([{ state: "error", detail: "The bundle is too large." }]);
    await expect(
      uploadBundle(s.client, OPTIONS, randomBytes(100), { projects: ["web"] }),
    ).rejects.toThrow(
      "statoss.test could not store the bundle: The bundle is too large.",
    );
  });

  it("groups chunks by count and by bytes", () => {
    const body = (n: number) => ({ sha1: "x", body: Buffer.alloc(n) });
    expect(
      requestsOf([body(100), body(100), body(100)], OPTIONS).map(
        (r) => r.length,
      ),
    ).toEqual([2, 1]);
    expect(
      requestsOf([body(5000), body(5000), body(100)], {
        ...OPTIONS,
        chunksPerRequest: 10,
      }).map((r) => r.length),
    ).toEqual([1, 2]);
  });
});
