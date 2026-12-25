import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { StoredException, StoredFrame } from "./event.ts";
import {
  PARTS_BYTES,
  PARTS_MAX,
  PART_MAX,
  type GroupingInput,
  boundParts,
  culpritFor,
  groupingFor,
  hashParts,
  normalizeFile,
  stripValues,
  titleFor,
} from "./grouping.ts";

function frame(over: Partial<StoredFrame>): StoredFrame {
  return {
    file: "",
    path: "",
    module: "",
    function: "",
    line: null,
    column: null,
    inApp: false,
    ...over,
  };
}

function exception(over: Partial<StoredException>): StoredException {
  return {
    type: "Error",
    value: "",
    module: "",
    mechanism: null,
    frames: [],
    ...over,
  };
}

function input(over: Partial<GroupingInput>): GroupingInput {
  return {
    exceptions: [],
    fingerprint: [],
    template: "",
    message: "",
    title: "<unlabeled event>",
    ...over,
  };
}

const appFrames = (line: number) => [
  frame({ file: "node:internal/x", function: "run", line: 1 }),
  frame({ module: "app.views", function: "checkout", line, inApp: true }),
  frame({
    file: "src/cart.js",
    function: "total",
    line: line + 5,
    inApp: true,
  }),
];

describe("hashParts", () => {
  it("is the first 8 bytes of the SHA-256, as an unsigned 64-bit decimal", () => {
    const parts = ["TypeError", "app.views checkout"];
    const digest = createHash("sha256").update(parts.join("\n")).digest();
    expect(hashParts(parts)).toBe(digest.readBigUInt64BE(0).toString());
    expect(BigInt(hashParts(parts))).toBeLessThan(
      BigInt("18446744073709551616"),
    );
    expect(hashParts(["a"])).not.toBe(hashParts(["b"]));
  });
});

describe("groupingFor", () => {
  it("1: uses the SDK's fingerprint, with {{ default }} as the default parts", () => {
    const base = input({
      exceptions: [exception({ type: "TypeError", frames: appFrames(10) })],
    });
    const custom = groupingFor({
      ...base,
      fingerprint: ["payments", "declined"],
    });
    expect(custom.rule).toBe("fingerprint");
    expect(custom.parts).toEqual(["payments", "declined"]);

    const withDefault = groupingFor({
      ...base,
      fingerprint: ["{{ default }}", "tenant-4"],
    });
    expect(withDefault.rule).toBe("fingerprint");
    expect(withDefault.parts).toEqual([
      "TypeError",
      "app.views checkout",
      "src/cart.js total",
      "tenant-4",
    ]);

    // A fingerprint of {{ default }} alone is the default grouping.
    const plain = groupingFor({ ...base, fingerprint: ["{{default}}"] });
    expect(plain.rule).toBe("in_app_frames");
    expect(plain.hash).toBe(groupingFor(base).hash);
  });

  it("2: uses each exception's type and in-app frames, without line numbers", () => {
    const a = groupingFor(
      input({
        exceptions: [
          exception({ type: "KeyError", frames: [frame({ function: "x" })] }),
          exception({ type: "TypeError", frames: appFrames(10) }),
        ],
      }),
    );
    expect(a.rule).toBe("in_app_frames");
    expect(a.parts).toEqual([
      "KeyError",
      "TypeError",
      "app.views checkout",
      "src/cart.js total",
    ]);
    const moved = groupingFor(
      input({
        exceptions: [
          exception({ type: "KeyError", frames: [frame({ function: "x" })] }),
          exception({
            type: "TypeError",
            value: "other",
            frames: appFrames(99),
          }),
        ],
      }),
    );
    expect(moved.hash).toBe(a.hash);
  });

  it("2: reads files the same across builds and hosts", () => {
    const at = (file: string) =>
      groupingFor(
        input({
          exceptions: [
            exception({
              frames: [frame({ file, function: "f", inApp: true })],
            }),
          ],
        }),
      ).hash;
    expect(at("https://cdn.example.com/static/js/main.8f3a2b1c.js?v=3")).toBe(
      at("https://www.example.com/static/js/main.1d2e3f4a.js"),
    );
  });

  it("3: uses every frame that names a function when none is in-app", () => {
    const g = groupingFor(
      input({
        exceptions: [
          exception({
            type: "Error",
            frames: [
              frame({ file: "lib/a.js", function: "?" }),
              frame({ file: "lib/b.js", function: "<anonymous>" }),
              frame({ file: "lib/c.js", function: "connect", line: 4 }),
            ],
          }),
        ],
      }),
    );
    expect(g.rule).toBe("frames");
    expect(g.parts).toEqual(["Error", "lib/c.js connect"]);
  });

  it("4: uses type and value without the values that change", () => {
    const g = (value: string) =>
      groupingFor(
        input({ exceptions: [exception({ type: "NotFound", value })] }),
      );
    const one = g(
      "Order 5f3a9b2c-1d2e-4f5a-8b9c-0d1e2f3a4b5c for ann@example.com not found at https://a.example/o/1 (id 42, 0xdeadbeef)",
    );
    expect(one.rule).toBe("exception");
    expect(one.parts).toEqual([
      "NotFound",
      "Order <uuid> for <email> not found at <url> (id <num>, <hex>)",
    ]);
    expect(
      g(
        "Order 0d1e2f3a-4b5c-4f5a-8b9c-5f3a9b2c1d2e for bo@example.org not found at https://a.example/o/2 (id 7, 0xbeef)",
      ).hash,
    ).toBe(one.hash);
    // Frames that name no function at all leave the exception rule.
    expect(
      groupingFor(
        input({
          exceptions: [
            exception({
              type: "E",
              value: "v",
              frames: [frame({ file: "a.js" })],
            }),
          ],
        }),
      ).rule,
    ).toBe("exception");
  });

  it("5: uses the message's template, else the message without its values", () => {
    const template = groupingFor(
      input({
        template: "Invoice %s could not be sent to %s",
        message: "Invoice 1042 could not be sent to ann@example.com",
      }),
    );
    expect(template.rule).toBe("message");
    expect(template.parts).toEqual(["Invoice %s could not be sent to %s"]);

    const a = groupingFor(
      input({ message: "Queue is backing up: 1234 jobs waiting" }),
    );
    const b = groupingFor(
      input({ message: "Queue is backing up: 99 jobs waiting" }),
    );
    expect(a.parts).toEqual(["Queue is backing up: <num> jobs waiting"]);
    expect(a.hash).toBe(b.hash);
  });

  it("6: uses the title when there is nothing else", () => {
    const g = groupingFor(input({ title: "<unlabeled event>" }));
    expect(g).toEqual({
      rule: "title",
      parts: ["<unlabeled event>"],
      hash: hashParts(["<unlabeled event>"]),
    });
  });
});

describe("normalizeFile", () => {
  it.each([
    [
      "https://cdn.example.com/static/js/main.8f3a2b1c.js?v=2#x",
      "/static/js/main.js",
    ],
    ["/assets/index-BWo3Yx8K.js", "/assets/index.js"],
    [
      "/_next/static/chunks/pages/_app-1234567890abcdef.js",
      "/_next/static/chunks/pages/_app.js",
    ],
    [
      "/_next/static/kJ3x9_aB2-QwErTy7uIoP/pages/index.js",
      "/_next/static/pages/index.js",
    ],
    ["/static/1.4.2/app.js", "/static/app.js"],
    ["app:///dist/server.js", "/dist/server.js"],
    ["webpack://shop/./src/cart.ts", "/./src/cart.ts"],
    ["file:///srv/app/main.js", "/srv/app/main.js"],
    ["C:\\app\\src\\main.js", "C:/app/src/main.js"],
    ["src/views.py", "src/views.py"],
    ["/static/js/2.chunk.js", "/static/js/2.chunk.js"],
  ])("%s reads %s", (file, expected) => {
    expect(normalizeFile(file)).toBe(expected);
  });
});

describe("stripValues", () => {
  it("takes out what differs between occurrences", () => {
    expect(stripValues("took 1.5 s, 3 retries")).toBe(
      "took <num> s, <num> retries",
    );
    expect(stripValues("hash 9f86d081884c7d65 bad")).toBe("hash <hex> bad");
    expect(stripValues("plain words stay")).toBe("plain words stay");
  });
});

describe("titleFor", () => {
  it("is the type and the value's first line", () => {
    expect(
      titleFor(
        [exception({ type: "TypeError", value: "\n x is undefined \nmore" })],
        "",
      ),
    ).toBe("TypeError: x is undefined");
  });

  it("is the thrown (last) exception's", () => {
    expect(
      titleFor(
        [
          exception({ type: "KeyError", value: "cause" }),
          exception({ type: "RuntimeError", value: "wrapped" }),
        ],
        "",
      ),
    ).toBe("RuntimeError: wrapped");
  });

  it("is the type alone, the message, or <unlabeled event>", () => {
    expect(titleFor([exception({ type: "MemoryError" })], "m")).toBe(
      "MemoryError",
    );
    expect(titleFor([], "first line\nsecond")).toBe("first line");
    expect(titleFor([exception({ type: "", value: "only value" })], "")).toBe(
      "only value",
    );
    expect(titleFor([], "")).toBe("<unlabeled event>");
  });

  it("is at most 200 characters", () => {
    const t = titleFor([exception({ type: "E", value: "x".repeat(500) })], "");
    expect(t).toHaveLength(200);
    expect(titleFor([], `${"a".repeat(199)}😀`)).toHaveLength(199);
  });
});

describe("culpritFor", () => {
  const frames = [
    frame({ file: "/srv/app/lib.js", function: "lib" }),
    frame({ file: "/srv/app/cart.js", function: "total", inApp: true }),
    frame({ file: "/srv/node_modules/x/index.js", function: "inner" }),
  ];

  it("is the transaction when given", () => {
    expect(culpritFor("GET /cart", [exception({ frames })], [])).toBe(
      "GET /cart",
    );
  });

  it("is the last in-app frame, else the last frame", () => {
    expect(culpritFor("", [exception({ frames })], [])).toBe(
      "total (/srv/app/cart.js)",
    );
    expect(
      culpritFor(
        "",
        [exception({ frames: frames.filter((f) => !f.inApp) })],
        [],
      ),
    ).toBe("inner (/srv/node_modules/x/index.js)");
  });

  it("uses the module without a file, and a message's own stack", () => {
    expect(
      culpritFor(
        "",
        [],
        [frame({ module: "billing.jobs", function: "send", inApp: true })],
      ),
    ).toBe("send (billing.jobs)");
    expect(
      culpritFor(
        "",
        [],
        [frame({ file: "https://a.example/main.js?x=1", function: "?" })],
      ),
    ).toBe("/main.js");
    expect(culpritFor("", [exception({})], [])).toBe("");
  });
});

describe("boundParts", () => {
  it("leaves the parts of a real event as they are", () => {
    const parts = ["app/main.js run", "Error", "x".repeat(PART_MAX)];
    expect(boundParts(parts)).toEqual(parts);
  });

  it("keeps the first 500, each at most 512 characters, within 64 KiB together", () => {
    expect(boundParts(Array.from({ length: 2000 }, () => "a"))).toHaveLength(
      PARTS_MAX,
    );
    // The cut falls between the halves of the last pair: it is dropped.
    const long = boundParts(["é".repeat(5000), `${"a".repeat(511)}😀`]);
    expect(long[0]).toHaveLength(PART_MAX);
    expect(long[1]).toBe("a".repeat(511));
    const wide = boundParts(Array.from({ length: 500 }, () => "é".repeat(500)));
    expect(wide.length).toBeLessThan(500);
    expect(Buffer.byteLength(wide.join(""))).toBeLessThanOrEqual(PARTS_BYTES);
  });

  it("is applied to a fingerprint and to {{ default }} inside one", () => {
    const g = groupingFor(
      input({
        fingerprint: ["{{ default }}", "{{ default }}", "z".repeat(9000)],
        exceptions: [
          exception({
            frames: Array.from({ length: 400 }, (_, i) =>
              frame({ file: "a.js", function: `f${i}`, inApp: true }),
            ),
          }),
        ],
      }),
    );
    expect(g.rule).toBe("fingerprint");
    expect(g.parts).toHaveLength(PARTS_MAX);
    expect(g.hash).toBe(hashParts(g.parts));
  });
});
