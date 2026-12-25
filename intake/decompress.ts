import type { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  constants,
  createBrotliDecompress,
  createGunzip,
  createInflate,
  createInflateRaw,
  createZstdDecompress,
} from "node:zlib";

/** The most a request body may hold, after decompression. */
export const MAX_BODY = 8 * 1024 * 1024;
/** An envelope's header line, read alone when it is what authenticates. */
export const MAX_HEADER_LINE = 64 * 1024;
/**
 * Bytes all request bodies being read may hold at once, decompressed, with
 * each decoder's own memory counted (DECODER_COST). Past it a request is
 * answered 503 and asked to come back in a second.
 */
export const BODY_BUDGET = 96 * 1024 * 1024;
/**
 * Bytes the reads whose key is not yet known may hold, together, in a pool
 * of their own: a decoder's memory and the few bytes up to the first line.
 * Two brotli decoders fit, so anyone can fill it for a few seconds but
 * nobody can take BODY_BUDGET from the requests that sent a key.
 */
export const PRE_AUTH_BUDGET = 40 * 1024 * 1024;
/** How long the first line of an unauthenticated body may take to arrive. */
export const FIRST_LINE_MS = 5_000;

/**
 * What a decoder may allocate for itself, whatever the body: brotli's
 * window is up to 16 MiB, zstd's is capped here at 8 MiB (ZSTD_WINDOW_LOG),
 * zlib's is 32 KiB. Measured 7 Oct 2026: 50 brotli decoders fed a frame
 * asking for the largest window held 860 MB.
 */
const DECODER_COST: Record<string, number> = {
  "": 0,
  gzip: 64 * 1024,
  deflate: 64 * 1024,
  br: 17 * 1024 * 1024,
  zstd: 9 * 1024 * 1024,
};
/** 8 MiB, the body cap: a frame asking for more is refused. */
const ZSTD_WINDOW_LOG = 23;

/** A body intake will not take, with the status and words to answer. */
export class BodyError extends Error {
  status: number;
  headers: Record<string, string>;
  constructor(
    status: number,
    detail: string,
    headers: Record<string, string> = {},
  ) {
    super(detail);
    this.status = status;
    this.headers = headers;
  }
}

export const tooLarge = () => new BodyError(413, "request body too large");
export const busy = () =>
  new BodyError(503, "busy, try again shortly", { "Retry-After": "1" });
const tooSlow = () =>
  new BodyError(408, "timed out waiting for the envelope header");

/**
 * Bytes held by the bodies being read, across all requests. A budget
 * with a parent is a share of it (log bodies, logs.ts): it takes from both.
 */
export class Budget {
  max: number;
  used = 0;
  /** The most ever held at once, for the tests. */
  peak = 0;
  parent: Budget | null;

  constructor(max: number, parent: Budget | null = null) {
    this.max = max;
    this.parent = parent;
  }

  take(n: number): boolean {
    if (this.used + n > this.max) return false;
    if (this.parent && !this.parent.take(n)) return false;
    this.used += n;
    this.peak = Math.max(this.peak, this.used);
    return true;
  }

  give(n: number): void {
    const back = Math.min(n, this.used);
    this.used -= back;
    this.parent?.give(back);
  }
}

/** The Content-Encoding values intake reads; empty means none. */
export function encodingOf(header: string | undefined): string {
  const enc = (header ?? "").trim().toLowerCase();
  if (enc === "" || enc === "identity") return "";
  if (enc === "x-gzip") return "gzip";
  if (["gzip", "deflate", "br", "zstd"].includes(enc)) return enc;
  throw new BodyError(415, `unsupported content encoding: ${enc.slice(0, 20)}`);
}

export interface ReadOptions {
  limit?: number;
  budget?: Budget;
  /**
   * Called with the first line once it has arrived (MAX_HEADER_LINE at
   * most); throwing a BodyError refuses the body before the rest is read.
   * Returning means the sender is known: what the read holds moves from
   * `preAuth` to `budget`, and the decoder's reservation is taken there.
   * The line has `firstLineMs` to arrive, else the read ends with 408.
   */
  firstLine?: (line: Buffer) => void;
  /**
   * With `firstLine`: the pool the read holds from until the line has
   * been accepted, apart from `budget`. Without it `budget` serves both.
   */
  preAuth?: Budget;
  /** FIRST_LINE_MS if unset. */
  firstLineMs?: number;
}

export interface Body {
  data: Buffer;
  /** Gives the body's bytes back to the budget once it is dealt with. */
  release: () => void;
}

/**
 * Reads a request body, decompressing it as `encoding` says, and stops at
 * `limit` bytes on either side of the decoder, so neither a long upload
 * nor a small bomb is ever held in full. The request is never destroyed
 * here, so the caller can still answer on its socket.
 */
export async function readBody(
  source: Readable,
  encoding: string,
  options: ReadOptions = {},
): Promise<Body> {
  const limit = options.limit ?? MAX_BODY;
  const budget = options.budget ?? new Budget(Infinity);
  const gated = options.firstLine !== undefined;
  // Until the first line names the sender, what is held is held in the
  // pre-auth pool, so an unknown sender never takes from `budget`.
  let pool = gated && options.preAuth ? options.preAuth : budget;
  let held = 0;
  const take = (n: number) => {
    if (!pool.take(n)) throw busy();
    held += n;
  };
  const release = () => {
    pool.give(held);
    held = 0;
  };
  /** The line was accepted: everything held so far moves to the budget. */
  const known = () => {
    if (pool === budget) return;
    if (!budget.take(held)) throw busy();
    pool.give(held);
    pool = budget;
  };
  try {
    const decoderCost = DECODER_COST[encoding] ?? 0;
    take(decoderCost);
    const chunks: Buffer[] = [];
    let size = 0;
    let lineSeen = !gated;
    const raw = capped(
      gated
        ? withinFirstLine(
            source.iterator({ destroyOnReturn: false }),
            options.firstLineMs ?? FIRST_LINE_MS,
            () => lineSeen,
          )
        : source.iterator({ destroyOnReturn: false }),
      limit,
    );
    const sink = async (decoded: AsyncIterable<Buffer>) => {
      for await (const chunk of decoded) {
        size += chunk.length;
        if (size > limit) throw tooLarge();
        take(chunk.length);
        chunks.push(chunk);
        if (!lineSeen && (chunk.includes(0x0a) || size > MAX_HEADER_LINE)) {
          lineSeen = true;
          options.firstLine?.(headerLine(chunks));
          known();
        }
      }
    };
    if (encoding === "") await sink(raw);
    else await decode(raw, encoding, sink);
    if (!lineSeen) {
      lineSeen = true;
      options.firstLine?.(headerLine(chunks));
      known();
    }
    // The decoder is done with its memory.
    pool.give(decoderCost);
    held -= decoderCost;
    if (chunks.length === 1) return { data: chunks[0], release };
    // Joining holds both for a moment.
    take(size);
    const data = Buffer.concat(chunks, size);
    chunks.length = 0;
    pool.give(size);
    held -= size;
    return { data, release };
  } catch (e) {
    release();
    throw e;
  }
}

/**
 * `source` as it comes, but ending in 408 if the first line has not been
 * seen `ms` after the start. A read still waiting for the sender is left
 * waiting (it ends with the connection), since stopping it would wait too.
 */
async function* withinFirstLine(
  source: AsyncIterable<Buffer | string>,
  ms: number,
  seen: () => boolean,
): AsyncGenerator<Buffer | string> {
  const it = source[Symbol.asyncIterator]();
  const deadline = Date.now() + ms;
  let stalled = false;
  try {
    for (;;) {
      let next: IteratorResult<Buffer | string>;
      if (seen()) {
        next = await it.next();
      } else {
        const left = deadline - Date.now();
        if (left <= 0) {
          stalled = true;
          throw tooSlow();
        }
        let timer: NodeJS.Timeout | undefined;
        const clock = new Promise<never>((_, no) => {
          timer = setTimeout(() => {
            stalled = true;
            no(tooSlow());
          }, left);
        });
        try {
          next = await Promise.race([it.next(), clock]);
        } finally {
          clearTimeout(timer);
        }
      }
      if (next.done) return;
      yield next.value;
    }
  } finally {
    if (!stalled) await it.return?.();
  }
}

/** The first line of what has arrived, refused when it is too long. */
function headerLine(chunks: Buffer[]): Buffer {
  const head = Buffer.concat(chunks);
  const end = head.indexOf(0x0a);
  const line = end === -1 ? head : head.subarray(0, end);
  if (line.length > MAX_HEADER_LINE)
    throw new BodyError(400, "invalid envelope: envelope header too long");
  return line;
}

async function decode(
  raw: AsyncGenerator<Buffer>,
  encoding: string,
  sink: (decoded: AsyncIterable<Buffer>) => Promise<void>,
): Promise<void> {
  const it = raw[Symbol.asyncIterator]();
  let decoder: Transform;
  let input: AsyncIterable<Buffer>;
  if (encoding === "deflate") {
    // HTTP's deflate is zlib-wrapped, but some clients send it raw; the
    // first two bytes tell them apart.
    let head = Buffer.alloc(0);
    let ended = false;
    while (head.length < 2) {
      const next = await it.next();
      if (next.done) {
        ended = true;
        break;
      }
      head = Buffer.concat([head, next.value]);
    }
    decoder = isZlibHeader(head) ? createInflate() : createInflateRaw();
    input = (async function* () {
      if (head.length) yield head;
      if (ended) return;
      for (;;) {
        const next = await it.next();
        if (next.done) return;
        yield next.value;
      }
    })();
  } else {
    decoder =
      encoding === "gzip"
        ? createGunzip()
        : encoding === "br"
          ? createBrotliDecompress()
          : createZstdDecompress({
              params: { [constants.ZSTD_d_windowLogMax]: ZSTD_WINDOW_LOG },
            });
    input = { [Symbol.asyncIterator]: () => it };
  }
  try {
    await pipeline(input, decoder, sink);
  } catch (e) {
    if (e instanceof BodyError) throw e;
    throw new BodyError(400, "could not decompress the request body");
  }
}

async function* capped(
  source: AsyncIterable<Buffer | string>,
  limit: number,
): AsyncGenerator<Buffer> {
  let size = 0;
  for await (const chunk of source) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    size += buf.length;
    if (size > limit) throw tooLarge();
    yield buf;
  }
}

/** RFC 1950: method 8, a window of at most 32K, and a checksum of 31. */
export function isZlibHeader(head: Buffer): boolean {
  if (head.length < 2) return false;
  const cmf = head[0];
  return (
    (cmf & 0x0f) === 8 && cmf >> 4 <= 7 && ((cmf << 8) | head[1]) % 31 === 0
  );
}
