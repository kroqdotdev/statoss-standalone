import { describe, expect, it } from "vitest";
import { eventFixture } from "./fixtures/helpers.ts";
import {
  BODY_MAX,
  type NormalizeContext,
  STRING_MAX,
  clampTime,
  cut,
  fit,
  formatTemplate,
  normalizeEvent,
  normalizeLevel,
  parseTime,
  userKey,
} from "./normalize.ts";
import { FILTERED } from "./scrub.ts";

const RECEIVED = Date.parse("2026-10-07T16:44:10.000Z");
const ctx: NormalizeContext = { received: RECEIVED, clientIp: "" };

function norm(
  raw: Record<string, unknown>,
  over: Partial<NormalizeContext> = {},
) {
  const n = normalizeEvent(raw, { ...ctx, ...over });
  if (!n) throw new Error("too large");
  return n;
}

const frame = (fn: string, inApp = true) => ({
  filename: "app.js",
  function: fn,
  lineno: 3,
  in_app: inApp,
});

describe("times", () => {
  it("reads float seconds, RFC 3339 and naive times as UTC", () => {
    expect(parseTime(1791390363.678)).toBe(1791390363678);
    expect(parseTime("1791390363.5")).toBe(1791390363500);
    expect(parseTime("2026-10-07T16:27:00.657120Z")).toBe(
      Date.parse("2026-10-07T16:27:00.657Z"),
    );
    expect(parseTime("2026-10-07T16:27:00.657120")).toBe(
      Date.parse("2026-10-07T16:27:00.657Z"),
    );
    expect(parseTime("2026-10-07T18:27:00+02:00")).toBe(
      Date.parse("2026-10-07T16:27:00Z"),
    );
    expect(parseTime("yesterday")).toBeNull();
    expect(parseTime(undefined)).toBeNull();
  });

  it("clamps to 30 days back and a minute ahead of arrival", () => {
    const day = 86_400_000;
    expect(clampTime(null, RECEIVED)).toBe(RECEIVED);
    expect(clampTime(RECEIVED - 40 * day, RECEIVED)).toBe(RECEIVED - 30 * day);
    expect(clampTime(RECEIVED + 3_600_000, RECEIVED)).toBe(RECEIVED + 60_000);
    expect(clampTime(RECEIVED - 5_000, RECEIVED)).toBe(RECEIVED - 5_000);
    expect(norm({ timestamp: "2020-01-01T00:00:00Z" }).ts).toBe(
      RECEIVED - 30 * day,
    );
  });
});

describe("levels", () => {
  it("reads Sentry's words and the SDKs' others", () => {
    expect(normalizeLevel("warn")).toBe("warning");
    expect(normalizeLevel("CRITICAL")).toBe("fatal");
    expect(normalizeLevel("log")).toBe("info");
    expect(normalizeLevel("debug")).toBe("debug");
    expect(normalizeLevel("notice")).toBe("notice");
    expect(normalizeLevel(undefined)).toBe("error");
    expect(norm({ level: "warn", message: "m" }).event.tags.level).toBe(
      "warning",
    );
  });
});

describe("shapes", () => {
  it("reads exception as {values}, as a list, and as one object", () => {
    const values = { exception: { values: [{ type: "E", value: "v" }] } };
    const list = { exception: [{ type: "E", value: "v" }] };
    const single = { exception: { type: "E", value: "v" } };
    for (const raw of [values, list, single]) {
      const e = norm(raw).event;
      expect(e.exceptions).toHaveLength(1);
      expect(e.title).toBe("E: v");
      expect(e.type).toBe("error");
    }
  });

  it("prefers stacktrace over raw_stacktrace", () => {
    const e = norm({
      exception: {
        values: [
          {
            type: "E",
            stacktrace: { frames: [frame("mapped")] },
            raw_stacktrace: { frames: [frame("minified")] },
          },
          { type: "F", raw_stacktrace: { frames: [frame("only_raw")] } },
        ],
      },
    }).event;
    expect(e.exceptions[0].frames[0].function).toBe("mapped");
    expect(e.exceptions[1].frames[0].function).toBe("only_raw");
  });

  it("takes an exception's stack from its thread when it has none", () => {
    const e = norm({
      exception: { values: [{ type: "E", thread_id: 2 }] },
      threads: {
        values: [
          { id: 1, stacktrace: { frames: [frame("main")] } },
          { id: 2, crashed: true, stacktrace: { frames: [frame("worker")] } },
        ],
      },
    }).event;
    expect(e.exceptions[0].frames.map((f) => f.function)).toEqual(["worker"]);
    const crashed = norm({
      exception: [{ type: "E" }],
      threads: [
        { id: 1, current: true, stacktrace: { frames: [frame("current")] } },
        { id: 2, crashed: true, stacktrace: { frames: [frame("crashed")] } },
      ],
    }).event;
    expect(crashed.exceptions[0].frames[0].function).toBe("crashed");
  });

  it("keeps a message's attached stack from threads", () => {
    const e = norm({
      message: "attached",
      threads: {
        values: [{ current: true, stacktrace: { frames: [frame("here")] } }],
      },
    }).event;
    expect(e.type).toBe("default");
    expect(e.stacktrace.map((f) => f.function)).toEqual(["here"]);
    expect(e.culprit).toBe("here (app.js)");
  });

  it("reads message as text, as logentry, and as the older object", () => {
    expect(norm({ message: "plain" }).event.message).toBe("plain");
    expect(
      norm({
        logentry: { message: "Hi %s", params: ["Ann"], formatted: "Hi Ann!" },
      }).event.message,
    ).toBe("Hi Ann!");
    expect(
      norm({ logentry: { message: "Hi %s", params: ["Ann"] } }).event.message,
    ).toBe("Hi Ann");
    const older = norm({
      message: { message: "Took %d ms", params: [12] },
    }).event;
    expect(older.message).toBe("Took 12 ms");
    expect(older.grouping.parts).toEqual(["Took %d ms"]);
  });

  it("formats %s templates and named parameters", () => {
    expect(formatTemplate("%s of %d (100%%)", ["a", 2])).toBe("a of 2 (100%)");
    expect(formatTemplate("%(who)s left", { who: "Bo" })).toBe("Bo left");
    expect(formatTemplate("%s and %s", ["one"])).toBe("one and %s");
    expect(formatTemplate("obj %s", [{ a: 1 }])).toBe('obj {"a":1}');
  });

  it("reads tags as an object or as pairs, strings only", () => {
    const expected = { a: "1", b: "true", c: "x" };
    expect(
      norm({ tags: { a: 1, b: true, c: "x", d: null, e: {} } }).event.tags,
    ).toMatchObject(expected);
    const pairs = norm({
      tags: [["a", 1], ["b", true], ["c", "x"], ["bad"], ["d", [1]]],
    }).event.tags;
    expect(pairs).toMatchObject(expected);
    expect(pairs).not.toHaveProperty("d");
  });

  it("cuts tags at 200 characters and keeps 100 of them", () => {
    const many = Object.fromEntries(
      Array.from({ length: 150 }, (_, i) => [`t${i}`, "v"]),
    );
    const tags = norm({ tags: { ...many } }).event.tags;
    expect(Object.keys(tags).filter((k) => k.startsWith("t"))).toHaveLength(
      100,
    );
    expect(
      norm({ tags: { long: "x".repeat(300) } }).event.tags.long,
    ).toHaveLength(200);
  });

  it("reads breadcrumbs as {values} or a list, keeping the last 100", () => {
    const crumbs = Array.from({ length: 120 }, (_, i) => ({
      timestamp: 1791390000 + i,
      message: `c${i}`,
      level: "warn",
    }));
    for (const raw of [
      { breadcrumbs: crumbs },
      { breadcrumbs: { values: crumbs } },
    ]) {
      const b = norm(raw).event.breadcrumbs;
      expect(b).toHaveLength(100);
      expect(b[0].message).toBe("c20");
      expect(b[99].message).toBe("c119");
      expect(b[0].level).toBe("warning");
      expect(b[0].timestamp).toBe("2026-10-07T16:20:20.000Z");
    }
  });

  it("reads request headers and query as objects or pairs", () => {
    const e = norm({
      request: {
        url: "https://a.example/x",
        method: "post",
        query_string: [
          ["page", "2"],
          ["token", "t"],
        ],
        headers: [
          ["User-Agent", "ua"],
          ["Accept", ["a", "b"]],
        ],
        cookies: "sid=1",
        env: { REMOTE_ADDR: "10.0.0.1" },
      },
    }).event;
    expect(e.request).toEqual({
      url: "https://a.example/x",
      method: "POST",
      query: `page=2&token=${FILTERED}`,
      headers: { "User-Agent": "ua", Accept: "a, b" },
    });
    expect(
      norm({ request: { query_string: "?a=1" } }).event.request?.query,
    ).toBe("a=1");
  });

  it("names the event id, from the event, the envelope, or anew", () => {
    expect(
      norm({ event_id: "0D22D0BA-16EC-49F0-8972-2002F540B431" }).event.eventId,
    ).toBe("0d22d0ba16ec49f089722002f540b431");
    expect(
      norm({}, { eventId: "207b2d8d67144641861f15687ec52538" }).event.eventId,
    ).toBe("207b2d8d67144641861f15687ec52538");
    expect(norm({ event_id: "nope" }).event.eventId).toMatch(/^[0-9a-f]{32}$/);
  });
});

describe("scrubbing", () => {
  const e = norm({
    message: "paid with 4111 1111 1111 1111",
    exception: {
      values: [
        {
          type: "PaymentError",
          value: "card 4242424242424242 declined",
          stacktrace: {
            frames: [
              {
                function: "charge",
                in_app: true,
                context_line: 'charge("4242424242424242")',
                vars: {
                  card_number: "x",
                  amount: 3,
                  nested: { password: "p" },
                },
              },
            ],
          },
        },
      ],
    },
    request: {
      url: "https://a.example/pay?step=2&api_key=k",
      headers: { Authorization: "Bearer t", Cookie: "s=1", "X-Trace": "ok" },
      data: { user: "ann", password: "hunter2" },
    },
    extra: { secret: "s", deep: { token: "t", ok: true } },
    contexts: { app: { session_id: "x", name: "shop" } },
    breadcrumbs: [{ message: "login", data: { csrf: "c", url: "/x?token=t" } }],
    tags: { session: "s1", page: "/pay?auth=a" },
    user: { id: 7, email: "ann@example.com" },
  }).event;

  it("filters under sensitive keys everywhere the doc lists", () => {
    expect(e.request?.url).toBe(
      `https://a.example/pay?step=2&api_key=${FILTERED}`,
    );
    expect(e.request?.headers).toEqual({
      Authorization: FILTERED,
      Cookie: FILTERED,
      "X-Trace": "ok",
    });
    expect(e.request?.data).toEqual({ user: "ann", password: FILTERED });
    expect(e.extra).toEqual({
      secret: FILTERED,
      deep: { token: FILTERED, ok: true },
    });
    expect(e.contexts.app).toEqual({ session_id: FILTERED, name: "shop" });
    expect(e.breadcrumbs[0].data).toEqual({
      csrf: FILTERED,
      url: `/x?token=${FILTERED}`,
    });
    expect(e.exceptions[0].frames[0].vars).toEqual({
      card_number: FILTERED,
      amount: 3,
      nested: { password: FILTERED },
    });
    expect(e.tags.session).toBe(FILTERED);
    expect(e.tags.page).toBe(`/pay?auth=${FILTERED}`);
  });

  it("takes card numbers out of every string, title included", () => {
    expect(e.message).toBe(`paid with ${FILTERED}`);
    expect(e.title).toBe(`PaymentError: card ${FILTERED} declined`);
    expect(e.exceptions[0].frames[0].contextLine).toBe(`charge("${FILTERED}")`);
    expect(JSON.stringify(e)).not.toMatch(/4111|4242/);
  });

  it("reads form and JSON bodies sent as text", () => {
    expect(
      norm({ request: { data: "a=1&password=x" } }).event.request?.data,
    ).toBe(`a=1&password=${FILTERED}`);
    expect(
      norm({ request: { data: '{"token":"t","n":1}' } }).event.request?.data,
    ).toEqual({
      token: FILTERED,
      n: 1,
    });
    expect(norm({ request: { data: "free text" } }).event.request?.data).toBe(
      "free text",
    );
  });
});

describe("the user's address", () => {
  it("is kept as sent", () => {
    expect(norm({ user: { ip_address: "203.0.113.9" } }).event.user?.ip).toBe(
      "203.0.113.9",
    );
  });

  it("is the sender's for {{auto}} and infer_ip, else nothing", () => {
    const sender = { clientIp: "198.51.100.4" };
    expect(
      norm({ user: { ip_address: "{{auto}}" } }, sender).event.user?.ip,
    ).toBe("198.51.100.4");
    expect(
      norm({ sdk: { name: "x", settings: { infer_ip: "auto" } } }, sender).event
        .user,
    ).toEqual({
      id: "",
      email: "",
      username: "",
      ip: "198.51.100.4",
      name: "",
    });
    expect(norm({ user: { id: 1 } }, sender).event.user?.ip).toBe("");
    expect(norm({ user: { ip_address: "{{auto}}" } }).event.user).toBeNull();
  });

  it("counts users by id, email, username, then address", () => {
    const u = { id: "", email: "", username: "", ip: "", name: "" };
    expect(userKey({ ...u, id: "7", email: "a@b" })).toBe("id:7");
    expect(userKey({ ...u, email: "a@b", ip: "1.2.3.4" })).toBe("email:a@b");
    expect(userKey({ ...u, username: "ann" })).toBe("username:ann");
    expect(userKey({ ...u, ip: "1.2.3.4" })).toBe("ip:1.2.3.4");
    expect(userKey(null)).toBe("");
  });
});

describe("derived tags", () => {
  it("adds environment, release, level, browser, os, runtime, url, handled and mechanism", () => {
    const e = norm({
      environment: "prod",
      release: "1.0",
      level: "error",
      tags: { level: "mine", team: "core" },
      request: {
        url: "https://a.example/cart?x=1",
        headers: {
          "user-agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.6099.109 Safari/537.36",
        },
      },
      contexts: { runtime: { name: "node", version: "v24.21.0" } },
      exception: [
        { type: "E", mechanism: { type: "onerror", handled: false } },
      ],
    }).event;
    expect(e.tags).toEqual({
      team: "core",
      environment: "prod",
      release: "1.0",
      level: "error",
      browser: "Chrome 120",
      os: "Windows 10",
      runtime: "node v24.21.0",
      url: "https://a.example/cart",
      handled: "no",
      mechanism: "onerror",
    });
    expect(e.contexts.browser).toEqual({
      name: "Chrome",
      version: "120",
      type: "browser",
    });
    expect(e.handled).toBe(false);
  });

  it.each([
    [
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.1 Mobile/15E148 Safari/604.1",
      "Safari 17",
      "iOS 17.1",
    ],
    [
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Safari/605.1.15",
      "Safari 17",
      "macOS 10.15",
    ],
    [
      "Mozilla/5.0 (X11; Linux x86_64; rv:121.0) Gecko/20100101 Firefox/121.0",
      "Firefox 121",
      "Linux",
    ],
    [
      "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36",
      "Chrome 120",
      "Android 14",
    ],
    [
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 Edg/120.0.2210.91",
      "Edge 120",
      "Windows 10",
    ],
  ])("reads %s", (ua, browser, os) => {
    const tags = norm({ request: { headers: { "User-Agent": ua } } }).event
      .tags;
    expect(tags.browser).toBe(browser);
    expect(tags.os).toBe(os);
  });

  it("says handled only when an SDK did", () => {
    expect(norm({ exception: [{ type: "E" }] }).event.handled).toBeNull();
    expect(norm({ exception: [{ type: "E" }] }).event.tags).not.toHaveProperty(
      "handled",
    );
    expect(
      norm({
        exception: [
          { type: "A", mechanism: { handled: true } },
          { type: "B", mechanism: { handled: false } },
        ],
      }).event.handled,
    ).toBe(false);
  });

  it("keeps the logger, and the app's own level and category trimmed", () => {
    const e = norm({
      logger: "payments",
      tags: {
        "statoss.level": "  Payment-Failed ",
        "statoss.category": " Billing ",
      },
    }).event;
    expect(e.tags).toMatchObject({
      logger: "payments",
      "statoss.level": "payment-failed",
      "statoss.category": "Billing",
    });
    const cut = norm({
      tags: {
        "statoss.level": "x".repeat(40),
        "statoss.category": "   ",
      },
    }).event.tags;
    expect(cut["statoss.level"]).toHaveLength(32);
    expect(cut).not.toHaveProperty("statoss.category");
    expect(norm({}).event.tags).not.toHaveProperty("logger");
  });
});

describe("sizes", () => {
  it("cuts strings at 8 KiB, on a character", () => {
    expect(cut("a".repeat(STRING_MAX))).toHaveLength(STRING_MAX);
    const long = cut("é".repeat(STRING_MAX));
    expect(Buffer.byteLength(long)).toBeLessThanOrEqual(STRING_MAX);
    expect(long.endsWith("...")).toBe(true);
    expect(
      norm({ message: "m".repeat(20_000) }).event.message.length,
    ).toBeLessThanOrEqual(STRING_MAX);
  });

  it("cuts extra and contexts at 5 levels deep", () => {
    const deep = { l1: { l2: { l3: { l4: { l5: { l6: "x" } } } } } };
    const e = norm({ extra: deep, contexts: { app: deep } }).event;
    expect(e.extra).toEqual({
      l1: { l2: { l3: { l4: { l5: "[too deep]" } } } },
    });
    // A context is itself the first level.
    expect(e.contexts.app).toEqual({
      l1: { l2: { l3: { l4: "[too deep]" } } },
    });
  });

  it("drops breadcrumbs first, then source lines, to fit 1 MiB", () => {
    const big = "y".repeat(8000);
    const raw = {
      exception: [
        {
          type: "E",
          stacktrace: {
            frames: Array.from({ length: 40 }, (_, i) => ({
              function: `f${i}`,
              in_app: true,
              pre_context: [big, big, big],
              context_line: big,
            })),
          },
        },
      ],
      breadcrumbs: Array.from({ length: 100 }, () => ({ message: big })),
    };
    const n = norm(raw);
    expect(Buffer.byteLength(n.body)).toBeLessThanOrEqual(BODY_MAX);
    expect(n.event.breadcrumbs).toHaveLength(0);
    expect(n.event.exceptions[0].frames[0].contextLine).toBeUndefined();
    expect(n.event.exceptions[0].frames).toHaveLength(40);

    // When dropping the older breadcrumbs is enough, the source lines stay.
    const lines = norm({
      exception: [
        {
          type: "E",
          stacktrace: {
            frames: Array.from({ length: 40 }, () => ({
              in_app: true,
              context_line: big,
            })),
          },
        },
      ],
      breadcrumbs: raw.breadcrumbs.map((b, i) => ({ ...b, category: `c${i}` })),
    });
    expect(lines.event.breadcrumbs).toHaveLength(50);
    expect(lines.event.breadcrumbs[0].category).toBe("c50");
    expect(lines.event.exceptions[0].frames[0].contextLine).toBe(big);
  });

  it("is null when nothing it may drop is enough", () => {
    // Names and paths are not dropped: 50 frames of four 8,000-character
    // strings, the least a stack is cut to, are 1.6 MB.
    const long = "n".repeat(8000);
    const raw = {
      exception: [
        {
          type: "E",
          stacktrace: {
            frames: Array.from({ length: 250 }, () => ({
              filename: long,
              abs_path: long,
              module: long,
              function: long,
              in_app: true,
            })),
          },
        },
      ],
    };
    expect(normalizeEvent(raw, ctx)).toBeNull();
  });

  it("stays quick on long values made to slow patterns down", () => {
    const hostile = [
      "a.".repeat(4000),
      "a@".repeat(4000),
      "a:".repeat(4000),
      "1-".repeat(4000),
    ];
    const started = performance.now();
    norm({
      exception: hostile.map((value) => ({ type: "E", value })),
      tags: { t: hostile[0] },
      extra: Object.fromEntries(hostile.map((v, i) => [`k${i}`, v])),
    });
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it("formats a zero-padded template in linear time", () => {
    const zeros = `%${"0".repeat(8100)}`;
    const started = performance.now();
    for (let i = 0; i < 200; i++) formatTemplate(zeros, [1]);
    // Unbounded, this was about 52 ms each: 10 seconds for 200.
    expect(performance.now() - started).toBeLessThan(200);
    expect(formatTemplate("%05.2f|%-3d|%(n)s", { n: "x" })).toBe(
      "%05.2f|%-3d|x",
    );
    expect(formatTemplate("%05.2f and %3d", [1.5, 7])).toBe("1.5 and 7");
  });

  it("reads a long User-Agent and file path in linear time", () => {
    const started = performance.now();
    for (let i = 0; i < 50; i++)
      norm({
        request: {
          headers: { "User-Agent": `Version/${"1".repeat(8000)}x` },
        },
        exception: [
          {
            type: "E",
            stacktrace: {
              frames: [
                {
                  filename: `${"a".repeat(8000)}x`,
                  function: "f",
                  in_app: true,
                },
              ],
            },
          },
        ],
      });
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe("caps on what an event can hold", () => {
  const named = (prefix: string, n: number) =>
    Array.from({ length: n }, (_, i) => ({ function: `${prefix}${i}` }));

  /** Runs `work` once warm and returns the milliseconds it took. */
  function timed<T>(work: () => T): [T, number] {
    work();
    const started = performance.now();
    const out = work();
    return [out, performance.now() - started];
  }

  it("keeps the first 10 and the last 240 frames of a stack, whatever its length", () => {
    const raw = {
      exception: {
        values: [
          {
            type: "E",
            value: "v",
            stacktrace: {
              frames: [
                ...named("head", 10),
                ...Array.from({ length: 349_000 }, () => ({})),
                ...named("tail", 240),
              ],
            },
          },
        ],
      },
    };
    // About 1 MiB of JSON, nearly all of it empty frames.
    expect(JSON.stringify(raw).length).toBeGreaterThan(1024 * 1024);
    const [n, ms] = timed(() => norm(raw));
    expect(ms).toBeLessThan(50);
    const names = n.event.exceptions[0].frames.map((f) => f.function);
    expect(names).toHaveLength(250);
    expect(names.slice(0, 10)).toEqual(
      named("head", 10).map((f) => f.function),
    );
    expect(names.slice(10)).toEqual(named("tail", 240).map((f) => f.function));
    // A message's own stack and a thread's are cut the same way.
    const msg = norm({
      message: "m",
      stacktrace: { frames: [...named("a", 400)] },
    }).event;
    expect(msg.stacktrace.map((f) => f.function)).toEqual([
      ...named("a", 10).map((f) => f.function),
      ...named("a", 400)
        .slice(-240)
        .map((f) => f.function),
    ]);
    // Short stacks are left as they are.
    expect(
      norm({
        exception: [{ type: "E", stacktrace: { frames: named("f", 250) } }],
      }).event.exceptions[0].frames,
    ).toHaveLength(250);
  });

  it("keeps the last 10 exceptions of a chain, the thrown one included", () => {
    const chain = Array.from({ length: 30 }, (_, i) => ({
      type: `E${i}`,
      value: `v${i}`,
    }));
    const e = norm({ exception: { values: chain } }).event;
    expect(e.exceptions.map((x) => x.type)).toEqual(
      chain.slice(-10).map((x) => x.type),
    );
    expect(e.title).toBe("E29: v29");
  });

  it("reads 1 MiB of exceptions and 1 MiB of threads quickly", () => {
    const empties = Array.from({ length: 349_000 }, () => ({}));
    const [e, ms] = timed(() =>
      norm({
        exception: {
          values: [...empties, { type: "Last", stacktrace: { frames: [] } }],
        },
      }),
    );
    expect(ms).toBeLessThan(50);
    expect(e.event.exceptions.map((x) => x.type)).toEqual(["Last"]);
    const [t, tms] = timed(() =>
      norm({
        exception: { values: [{ type: "E", thread_id: 1 }] },
        threads: {
          values: [...empties, { id: 1, stacktrace: { frames: [] } }],
        },
      }),
    );
    expect(tms).toBeLessThan(50);
    expect(t.event.exceptions).toHaveLength(1);
  });

  it("bounds the grouping's parts, in number and in bytes", () => {
    const parts = Array.from({ length: 50 }, (_, i) => `${i}`.repeat(8000));
    const e = norm({ message: "m", fingerprint: parts }).event;
    expect(e.grouping.rule).toBe("fingerprint");
    expect(e.grouping.parts.length).toBeGreaterThan(0);
    for (const p of e.grouping.parts) expect(p.length).toBeLessThanOrEqual(512);
    expect(Buffer.byteLength(e.grouping.parts.join(""))).toBeLessThanOrEqual(
      64 * 1024,
    );
    // And from frames: 10 exceptions of 250 in-app frames each.
    const chain = Array.from({ length: 10 }, (_, i) => ({
      type: `E${i}`,
      stacktrace: {
        frames: Array.from({ length: 250 }, (_, j) => ({
          function: `f${j}`,
          filename: `file${i}.js`,
          in_app: true,
        })),
      },
    }));
    const g = norm({ exception: chain }).event.grouping;
    expect(g.rule).toBe("in_app_frames");
    expect(g.parts).toHaveLength(500);
    expect(g.hash).toBe(norm({ exception: chain }).event.grouping.hash);
  });

  it("trims a stored event's stacks before it is first written out", () => {
    const base = norm({
      exception: [{ type: "E", stacktrace: { frames: named("f", 3) } }],
    }).event;
    const frames = Array.from(
      { length: 300_000 },
      () => base.exceptions[0].frames[0],
    );
    const huge = {
      ...base,
      exceptions: Array.from({ length: 40 }, () => ({
        ...base.exceptions[0],
        frames,
      })),
      stacktrace: frames,
    };
    const started = performance.now();
    const body = fit(huge);
    expect(performance.now() - started).toBeLessThan(200);
    const stored = JSON.parse(body ?? "null");
    expect(stored.exceptions).toHaveLength(10);
    expect(stored.exceptions[0].frames).toHaveLength(250);
    expect(stored.stacktrace).toHaveLength(250);
  });
});

describe("real SDK events", () => {
  it("@sentry/node: an exception", () => {
    const n = norm(eventFixture("node-exception"));
    const e = n.event;
    expect(e).toMatchObject({
      eventId: "0d22d0ba16ec49f089722002f540b431",
      type: "error",
      level: "error",
      platform: "node",
      environment: "production",
      release: "checkout@1.4.2",
      serverName: "web-1",
      title: "TypeError: Cannot read properties of undefined (reading 'id')",
      culprit: "parseOrder (/srv/app/node-sdk.mjs)",
      handled: true,
      sdk: { name: "sentry.javascript.node", version: "11.4.0" },
      user: { id: "user-42" },
    });
    expect(e.extra).toEqual({ api_key: FILTERED, note: `card ${FILTERED}` });
    expect(e.breadcrumbs[0].data).toEqual({ password: FILTERED });
    expect(e.grouping).toMatchObject({
      rule: "in_app_frames",
      parts: [
        "TypeError",
        "node-sdk ?",
        "node-sdk handle",
        "node-sdk parseOrder",
      ],
    });
    expect(e.tags).toMatchObject({
      region: "eu",
      runtime: "node v24.21.0",
      handled: "yes",
    });
    expect(e.exceptions[0].frames.at(-1)?.contextLine).toBe(
      "  return JSON.parse(raw).order.id;",
    );
    expect(JSON.parse(n.body)).toEqual(e);
  });

  it("@sentry/node: the same error twice groups together, another apart", () => {
    const a = norm(eventFixture("node-exception")).event.grouping.hash;
    const b = norm(eventFixture("node-exception-again")).event.grouping.hash;
    const c = norm(eventFixture("node-other-exception")).event.grouping.hash;
    expect(a).toBe(b);
    expect(c).not.toBe(a);
  });

  it("@sentry/node: captureMessage's made-up exception is a message", () => {
    const raw = eventFixture("node-message");
    const e = norm(raw).event;
    expect(e.type).toBe("default");
    expect(e.exceptions).toEqual([]);
    expect(e.stacktrace.length).toBeGreaterThan(0);
    expect(e.title).toBe("Queue is backing up: 1234 jobs waiting");
    expect(e.level).toBe("warning");
    expect(e.grouping.parts).toEqual([
      "Queue is backing up: <num> jobs waiting",
    ]);
    expect(e.handled).toBeNull();
  });

  it("@sentry/node: a parameterized message groups by its template", () => {
    const e = norm(eventFixture("node-parameterized-message")).event;
    expect(e.title).toBe("User u-7 failed to log in 3 times");
    expect(e.grouping).toMatchObject({
      rule: "message",
      parts: ["User %s failed to log in %s times"],
    });
  });

  it("@sentry/node: an unhandled rejection", () => {
    const e = norm(eventFixture("node-unhandled-rejection")).event;
    expect(e.title).toBe("RangeError: timeout after 3000 ms");
    expect(e.handled).toBe(false);
    expect(e.tags.mechanism).toBe("auto.node.onunhandledrejection");
    expect(e.culprit).toBe("Timeout._onTimeout (/srv/app/node-sdk.mjs)");
  });

  it("@sentry/browser: an exception, the sender's address asked for", () => {
    const e = norm(eventFixture("browser-exception"), {
      clientIp: "203.0.113.7",
    }).event;
    expect(e.platform).toBe("javascript");
    expect(e.title).toBe(
      "TypeError: Cannot read properties of undefined (reading 'map')",
    );
    expect(e.culprit).toBe("renderCart (/srv/app/browser-sdk.mjs)");
    expect(e.request?.url).toBe(
      `https://shop.example.com/checkout?step=2&token=${FILTERED}`,
    );
    expect(e.user).toMatchObject({
      email: "ann@example.com",
      ip: "203.0.113.7",
    });
    expect(e.tags.url).toBe("https://shop.example.com/checkout");
    expect(
      norm(eventFixture("browser-exception-again")).event.grouping.hash,
    ).toBe(e.grouping.hash);
  });

  it("@sentry/browser: an error naming a UUID", () => {
    const e = norm(eventFixture("browser-error-with-uuid")).event;
    expect(e.title).toBe(
      "Error: Order 5f3a9b2c-1d2e-4f5a-8b9c-0d1e2f3a4b5c not found",
    );
    expect(e.grouping.rule).toBe("in_app_frames");
  });

  it("sentry-sdk (Python): an exception with local variables", () => {
    const e = norm(eventFixture("python-exception")).event;
    expect(e.title).toBe("PaymentDeclined: card declined for amount 1250");
    expect(e.culprit).toBe("charge (python_sdk.py)");
    expect(e.user?.id).toBe("99");
    expect(e.timestamp).toBe("2026-10-07T16:44:08.703Z");
    expect(e.exceptions[0].frames[1].vars).toEqual({
      amount: "1250",
      card_number: FILTERED,
      secret_token: FILTERED,
    });
    expect(e.grouping.parts).toEqual([
      "PaymentDeclined",
      "__main__ checkout",
      "__main__ charge",
    ]);
    expect(
      norm(eventFixture("python-exception-again")).event.grouping.hash,
    ).toBe(e.grouping.hash);
    expect(norm(eventFixture("python-key-error")).event.grouping.hash).not.toBe(
      e.grouping.hash,
    );
  });

  it("sentry-sdk (Python): a logging call and a message", () => {
    const log = norm(eventFixture("python-logging")).event;
    expect(log).toMatchObject({
      type: "default",
      logger: "billing.jobs",
      title: "Invoice 1042 could not be sent to ann@example.com",
      grouping: {
        rule: "message",
        parts: ["Invoice %s could not be sent to %s"],
      },
    });
    const msg = norm(eventFixture("python-message")).event;
    expect(msg.title).toBe("Nightly import finished with 12 warnings");
    expect(msg.level).toBe("warning");
  });

  it("sentry-sdk (Python): the excepthook's unhandled error", () => {
    const e = norm(eventFixture("python-excepthook")).event;
    expect(e.title).toBe(
      "ZeroDivisionError: division by zero in report totals",
    );
    expect(e.handled).toBe(false);
    expect(e.tags.mechanism).toBe("excepthook");
    expect(e.tags.runtime).toBe("CPython 3.12.3");
    expect(e.breadcrumbs.at(-1)?.message).toBe(
      "Invoice 1042 could not be sent to ann@example.com",
    );
  });
});
