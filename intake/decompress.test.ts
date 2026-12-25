import { PassThrough, Readable } from "node:stream";
import {
  brotliCompressSync,
  constants,
  deflateRawSync,
  deflateSync,
  gzipSync,
  zstdCompressSync,
} from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  BodyError,
  Budget,
  MAX_BODY,
  MAX_HEADER_LINE,
  type ReadOptions,
  encodingOf,
  isZlibHeader,
  readBody,
} from "./decompress.ts";
import { envelopeFixture } from "./fixtures/helpers.ts";

/** A body arriving in small pieces, as a socket delivers it. */
function stream(buf: Buffer, chunk = 1000): Readable {
  const pieces: Buffer[] = [];
  for (let i = 0; i < buf.length; i += chunk)
    pieces.push(buf.subarray(i, i + chunk));
  return Readable.from(pieces, { objectMode: false });
}

async function read(
  buf: Buffer,
  header: string | undefined,
  options: ReadOptions = {},
): Promise<Buffer> {
  return (await readBody(stream(buf), encodingOf(header), options)).data;
}

async function failure(p: Promise<unknown>): Promise<BodyError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof BodyError) return e;
    throw e;
  }
  throw new Error("did not fail");
}

const body = envelopeFixture("python-exception");

describe("encodingOf", () => {
  it("names what intake reads", () => {
    expect(encodingOf(undefined)).toBe("");
    expect(encodingOf("identity")).toBe("");
    expect(encodingOf(" GZIP ")).toBe("gzip");
    expect(encodingOf("x-gzip")).toBe("gzip");
    expect(encodingOf("deflate")).toBe("deflate");
    expect(encodingOf("br")).toBe("br");
    expect(encodingOf("zstd")).toBe("zstd");
  });

  it("refuses the rest with 415", () => {
    expect(() => encodingOf("compress")).toThrow(BodyError);
    try {
      encodingOf("gzip, br");
    } catch (e) {
      expect((e as BodyError).status).toBe(415);
    }
  });
});

describe("readBody", () => {
  it("reads a plain body", async () => {
    expect((await read(body, undefined)).equals(body)).toBe(true);
  });

  it.each([
    ["gzip", gzipSync],
    ["deflate", deflateSync],
    ["br", brotliCompressSync],
    ["zstd", zstdCompressSync],
  ] as const)("decompresses %s", async (encoding, compress) => {
    const out = await read(compress(body), encoding);
    expect(out.equals(body)).toBe(true);
  });

  it("decompresses raw deflate, as some clients send it", async () => {
    const raw = deflateRawSync(body);
    expect(isZlibHeader(raw)).toBe(false);
    expect((await read(raw, "deflate")).equals(body)).toBe(true);
  });

  it("decompresses deflate arriving a byte at a time", async () => {
    const out = await readBody(
      stream(deflateSync(body), 1),
      encodingOf("deflate"),
    );
    expect(out.data.equals(body)).toBe(true);
  });

  it("reads gzip members one after another", async () => {
    const two = Buffer.concat([gzipSync("ab"), gzipSync("cd")]);
    expect((await read(two, "gzip")).toString()).toBe("abcd");
  });

  it("takes 8 MiB at most", async () => {
    expect(MAX_BODY).toBe(8 * 1024 * 1024);
    const e = await failure(
      read(Buffer.alloc(5000), undefined, { limit: 4096 }),
    );
    expect(e.status).toBe(413);
  });

  it.each([
    ["gzip", gzipSync],
    ["deflate", deflateSync],
    ["br", brotliCompressSync],
    ["zstd", zstdCompressSync],
  ] as const)(
    "stops a %s bomb past the limit with 413",
    async (encoding, compress) => {
      // 8 MiB of zeros packs into a few kilobytes, against a 1 MiB limit.
      const bomb = compress(Buffer.alloc(8 * 1024 * 1024));
      expect(bomb.length).toBeLessThan(64 * 1024);
      const e = await failure(read(bomb, encoding, { limit: 1024 * 1024 }));
      expect(e.status).toBe(413);
    },
  );

  it("refuses a zstd frame asking for a window over 8 MiB", async () => {
    const wide = zstdCompressSync(Buffer.alloc(32 * 1024 * 1024, 1), {
      params: { [constants.ZSTD_c_windowLog]: 25 },
    });
    expect((await failure(read(wide, "zstd"))).status).toBe(400);
  });

  it("answers 400 for a body that is not what it says", async () => {
    expect((await failure(read(body, "gzip"))).status).toBe(400);
    expect((await failure(read(body, "zstd"))).status).toBe(400);
    expect((await failure(read(Buffer.alloc(0), "gzip"))).status).toBe(400);
  });

  it("leaves the request open, so 413 can still be answered", async () => {
    const source = stream(Buffer.alloc(10_000), 100);
    await failure(readBody(source, "", { limit: 1000 }));
    expect(source.destroyed).toBe(false);
  });
});

describe("the first line", () => {
  // "{}\n" and then five million empty items: 19 MiB, 19 KB gzipped.
  const bomb = gzipSync(
    Buffer.concat([Buffer.from("{}\n"), Buffer.alloc(5_000_000 * 4, "{}\n\n")]),
  );

  it("is handed over before the rest is read, which a refusal stops", async () => {
    expect(bomb.length).toBeLessThan(64 * 1024);
    const budget = new Budget(1024 * 1024 * 1024);
    const seen: string[] = [];
    const e = await failure(
      read(bomb, "gzip", {
        budget,
        firstLine: (line) => {
          seen.push(line.toString());
          throw new BodyError(401, "missing authorization information");
        },
      }),
    );
    expect(e.status).toBe(401);
    expect(seen).toEqual(["{}"]);
    // A decoder's worth of output at most, never the 19 MiB.
    expect(budget.peak).toBeLessThan(256 * 1024);
    expect(budget.used).toBe(0);
  });

  it("is the whole body when there is no newline", async () => {
    const seen: string[] = [];
    await read(Buffer.from('{"dsn":"x"}'), undefined, {
      firstLine: (line) => seen.push(line.toString()),
    });
    expect(seen).toEqual(['{"dsn":"x"}']);
  });

  it("is refused past 64 KiB", async () => {
    const long = Buffer.alloc(MAX_HEADER_LINE + 10, "a");
    const e = await failure(
      read(long, undefined, { firstLine: () => undefined }),
    );
    expect(e.status).toBe(400);
  });
});

describe("before the sender is known", () => {
  const MIB = 1024 * 1024;
  const line = Buffer.from('{"dsn":"x"}\n{"type":"event"}\n{}');

  it("holds a decoder's memory in the pre-auth pool, then moves it to the budget", async () => {
    const budget = new Budget(64 * MIB);
    const preAuth = new Budget(40 * MIB);
    let during: [number, number] = [-1, -1];
    const b = await readBody(stream(brotliCompressSync(line)), "br", {
      budget,
      preAuth,
      firstLine: () => {
        during = [budget.used, preAuth.used];
      },
    });
    // At the first line the shared budget had nothing of this read's.
    expect(during[0]).toBe(0);
    expect(during[1]).toBeGreaterThanOrEqual(17 * MIB);
    expect(preAuth.used).toBe(0);
    expect(budget.peak).toBeGreaterThanOrEqual(17 * MIB);
    expect(b.data.equals(line)).toBe(true);
    expect(budget.used).toBe(line.length);
    b.release();
    expect(budget.used).toBe(0);
    expect(preAuth.used).toBe(0);
  });

  it("answers 503 when the key is good but the budget has no room for the decoder", async () => {
    const budget = new Budget(4 * MIB);
    const preAuth = new Budget(40 * MIB);
    const e = await failure(
      readBody(stream(brotliCompressSync(line)), "br", {
        budget,
        preAuth,
        firstLine: () => undefined,
      }),
    );
    expect(e.status).toBe(503);
    expect(budget.used).toBe(0);
    expect(budget.peak).toBe(0);
    expect(preAuth.used).toBe(0);
  });

  it("answers 503 when the pre-auth pool is full, without touching the budget", async () => {
    const budget = new Budget(64 * MIB);
    const preAuth = new Budget(10 * MIB);
    const e = await failure(
      readBody(stream(brotliCompressSync(line)), "br", {
        budget,
        preAuth,
        firstLine: () => undefined,
      }),
    );
    expect(e.status).toBe(503);
    expect(budget.peak).toBe(0);
  });

  it("gives the pool back when the line is refused", async () => {
    const budget = new Budget(64 * MIB);
    const preAuth = new Budget(40 * MIB);
    const e = await failure(
      readBody(stream(gzipSync(line)), "gzip", {
        budget,
        preAuth,
        firstLine: () => {
          throw new BodyError(403, "unknown key for this app");
        },
      }),
    );
    expect(e.status).toBe(403);
    expect(preAuth.used).toBe(0);
    expect(budget.peak).toBe(0);
  });

  it("ends with 408 when the first line does not come in time, and gives the room back", async () => {
    const budget = new Budget(64 * MIB);
    const preAuth = new Budget(40 * MIB);
    const source = new PassThrough();
    source.write('{"dsn":');
    const started = Date.now();
    const e = await failure(
      readBody(source, "", {
        budget,
        preAuth,
        firstLineMs: 80,
        firstLine: () => undefined,
      }),
    );
    expect(e.status).toBe(408);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(preAuth.used).toBe(0);
    expect(budget.peak).toBe(0);
    // The request is left alone, so the answer can still be written.
    expect(source.destroyed).toBe(false);
    source.destroy();
  });

  it("does not let a trickle keep the first line waiting past its time", async () => {
    const source = new PassThrough();
    const timer = setInterval(() => source.write("a"), 10);
    try {
      const e = await failure(
        readBody(source, "", {
          firstLineMs: 80,
          firstLine: () => undefined,
        }),
      );
      expect(e.status).toBe(408);
    } finally {
      clearInterval(timer);
      source.destroy();
    }
  });

  it("waits no longer once the line has come", async () => {
    const source = new PassThrough();
    source.write('{"dsn":"x"}\n');
    const seen: string[] = [];
    const pending = readBody(source, "", {
      firstLineMs: 50,
      firstLine: (l) => seen.push(l.toString()),
    });
    await new Promise((r) => setTimeout(r, 150));
    source.end("rest");
    const b = await pending;
    expect(seen).toEqual(['{"dsn":"x"}']);
    expect(b.data.toString()).toBe('{"dsn":"x"}\nrest');
  });
});

describe("the budget", () => {
  it("answers 503 with Retry-After when the bodies in flight are full", async () => {
    const budget = new Budget(4096);
    const e = await failure(read(Buffer.alloc(5000), undefined, { budget }));
    expect(e.status).toBe(503);
    expect(e.headers).toEqual({ "Retry-After": "1" });
    expect(budget.used).toBe(0);
  });

  it("counts a decoder's own memory: brotli's window is up to 16 MiB", async () => {
    const budget = new Budget(10 * 1024 * 1024);
    const e = await failure(read(brotliCompressSync(body), "br", { budget }));
    expect(e.status).toBe(503);
    expect((await read(gzipSync(body), "gzip", { budget })).equals(body)).toBe(
      true,
    );
  });

  it("holds the body until it is released", async () => {
    const budget = new Budget(1024 * 1024);
    const b = await readBody(stream(body, 100), "", { budget });
    expect(budget.used).toBe(body.length);
    b.release();
    expect(budget.used).toBe(0);
    b.release();
    expect(budget.used).toBe(0);
  });
});
