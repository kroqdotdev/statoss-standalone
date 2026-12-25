import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { CliError } from "./errors.ts";
import type { Client } from "./http.ts";
import { ORG } from "./context.ts";

/**
 * Uploads an artifact bundle as sentry-cli does: the server's chunk
 * options first, then assemble, which names the chunks it lacks; those go
 * up as multipart, gzipped, each named by the SHA-1 of its bytes; then
 * assemble again until it answers ok.
 */

export interface ChunkOptions {
  chunkSize: number;
  chunksPerRequest: number;
  maxFileSize: number;
  maxRequestSize: number;
  concurrency: number;
  compression: string[];
}

const CHUNK_PATH = `/api/0/organizations/${ORG}/chunk-upload/`;
const ASSEMBLE_PATH = `/api/0/organizations/${ORG}/artifactbundle/assemble/`;

/** sentry-cli's defaults, for what the server leaves out. */
const DEFAULTS: ChunkOptions = {
  chunkSize: 8 * 1024 * 1024,
  chunksPerRequest: 64,
  maxFileSize: 2 * 1024 * 1024 * 1024,
  maxRequestSize: 32 * 1024 * 1024,
  concurrency: 1,
  compression: [],
};

/** The polls of assemble while the server puts a bundle together. */
const POLLS = 30;
const POLL_MAX_MS = 10_000;
/** A form's bytes besides the chunks: boundaries and part headers. */
const PART_BYTES = 512;

export const sha1 = (data: Uint8Array) =>
  createHash("sha1").update(data).digest("hex");

function whole(v: unknown, fallback: number): number {
  return typeof v === "number" && Number.isInteger(v) && v > 0 ? v : fallback;
}

/** The server's chunk options, checked for what this CLI can send. */
export async function chunkOptions(client: Client): Promise<ChunkOptions> {
  const o = await client.request<Record<string, unknown>>("GET", CHUNK_PATH, {
    idempotent: true,
  });
  if (Array.isArray(o.accept) && !o.accept.includes("artifact_bundles"))
    throw new CliError(`${client.base.host} does not take artifact bundles.`);
  if (o.hashAlgorithm !== undefined && o.hashAlgorithm !== "sha1")
    throw new CliError(
      `${client.base.host} wants chunks hashed with ${String(o.hashAlgorithm)}, not sha1.`,
    );
  return {
    chunkSize: whole(o.chunkSize, DEFAULTS.chunkSize),
    chunksPerRequest: whole(o.chunksPerRequest, DEFAULTS.chunksPerRequest),
    maxFileSize: whole(o.maxFileSize, DEFAULTS.maxFileSize),
    maxRequestSize: whole(o.maxRequestSize, DEFAULTS.maxRequestSize),
    concurrency: whole(o.concurrency, DEFAULTS.concurrency),
    compression: Array.isArray(o.compression)
      ? o.compression.filter((c): c is string => typeof c === "string")
      : DEFAULTS.compression,
  };
}

export interface Chunk {
  sha1: string;
  data: Buffer;
}

export function chunksOf(data: Buffer, size: number): Chunk[] {
  const out: Chunk[] = [];
  for (let at = 0; at < data.length; at += size) {
    const part = data.subarray(at, at + size);
    out.push({ sha1: sha1(part), data: part });
  }
  return out;
}

/**
 * Chunks as the requests that carry them: at most chunksPerRequest each,
 * and under maxRequestSize with the form around them.
 */
export function requestsOf(
  chunks: Array<{ sha1: string; body: Buffer }>,
  options: ChunkOptions,
): Array<Array<{ sha1: string; body: Buffer }>> {
  const out: Array<Array<{ sha1: string; body: Buffer }>> = [];
  let current: Array<{ sha1: string; body: Buffer }> = [];
  let bytes = 0;
  for (const c of chunks) {
    const size = c.body.length + PART_BYTES;
    if (
      current.length > 0 &&
      (current.length >= options.chunksPerRequest ||
        bytes + size > options.maxRequestSize)
    ) {
      out.push(current);
      current = [];
      bytes = 0;
    }
    current.push(c);
    bytes += size;
  }
  if (current.length > 0) out.push(current);
  return out;
}

async function sendChunks(
  client: Client,
  options: ChunkOptions,
  chunks: Chunk[],
): Promise<void> {
  const gzip = options.compression.includes("gzip");
  const bodies = chunks.map((c) => ({
    sha1: c.sha1,
    body: gzip ? gzipSync(c.data) : c.data,
  }));
  const requests = requestsOf(bodies, options);
  let next = 0;
  const worker = async () => {
    while (next < requests.length) {
      const batch = requests[next++];
      const form = new FormData();
      for (const c of batch)
        form.append("file", new Blob([new Uint8Array(c.body)]), c.sha1);
      await client.request("POST", CHUNK_PATH, {
        form,
        idempotent: true,
        timeoutMs: 300_000,
      });
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(options.concurrency, requests.length) },
      worker,
    ),
  );
}

export interface AssembleTarget {
  projects: string[];
  version?: string;
  dist?: string;
}

interface AssembleAnswer {
  state?: string;
  missingChunks?: string[];
  detail?: string | null;
}

/** Uploads one bundle and waits until the server has stored it. */
export async function uploadBundle(
  client: Client,
  options: ChunkOptions,
  zip: Buffer,
  target: AssembleTarget,
): Promise<void> {
  const chunks = chunksOf(zip, options.chunkSize);
  const body = {
    checksum: sha1(zip),
    chunks: chunks.map((c) => c.sha1),
    projects: target.projects,
    ...(target.version ? { version: target.version } : {}),
    ...(target.dist ? { dist: target.dist } : {}),
  };
  let sent = 0;
  for (let poll = 0; ;) {
    const answer = await client.request<AssembleAnswer>("POST", ASSEMBLE_PATH, {
      json: body,
      idempotent: true,
    });
    if (answer.state === "ok") return;
    if (answer.state === "error")
      throw new CliError(
        `${client.base.host} could not store the bundle: ${answer.detail || "no reason given"}`,
      );
    const missing = new Set(answer.missingChunks ?? []);
    if (answer.state === "not_found" && missing.size > 0) {
      if (sent >= 2)
        throw new CliError(
          `${client.base.host} did not keep the chunks sent. Try again.`,
        );
      sent++;
      await sendChunks(
        client,
        options,
        chunks.filter((c) => missing.has(c.sha1)),
      );
      continue;
    }
    // Created or assembling: the server is at it.
    if (++poll > POLLS)
      throw new CliError(
        `${client.base.host} did not finish storing the bundle in time.`,
      );
    await client.wait(Math.min(500 * 2 ** poll, POLL_MAX_MS));
  }
}
