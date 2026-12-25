import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Io } from "./context.ts";
import type { Fetch } from "./http.ts";
import {
  formatLine,
  jsonLine,
  type LogLine,
  printable,
  sinceParams,
  TAIL_EVERY_MS,
} from "./logs.ts";
import { run } from "./main.ts";

const KEY = "sk_read_secret_never_printed";
const NOW = Date.parse("2026-10-08T12:00:00.000Z");

function line(over: Partial<LogLine> = {}): LogLine {
  return {
    id: "1791462000000000000-0123456789abcdef",
    appId: "ap-1",
    appSlug: "web",
    time: "2026-10-08T11:59:58.123456789Z",
    severity: 9,
    level: "info",
    levelLabel: "Info",
    body: "Paid",
    service: "checkout",
    environment: "production",
    release: null,
    source: "sentry",
    traceId: null,
    spanId: null,
    attributes: {},
    pattern: "Paid",
    ...over,
  };
}

interface Call {
  path: string;
  params: Record<string, string>;
  auth: string | null;
}

type Answer =
  Response | Error | ((call: Call) => Response | Error | Promise<Response>);

/** A fetch that answers each call in turn, and keeps what was asked. */
function fake(answers: Answer[]) {
  const calls: Call[] = [];
  const fetch: Fetch = async (input, init) => {
    const url = new URL(String(input));
    const call: Call = {
      path: url.pathname,
      params: Object.fromEntries(url.searchParams),
      auth: new Headers(init?.headers).get("authorization"),
    };
    calls.push(call);
    let next = answers.shift();
    if (!next) throw new Error(`nothing to answer ${url}`);
    if (typeof next === "function") next = await next(call);
    if (next instanceof Error) throw next;
    return next;
  };
  return { fetch, calls };
}

const json = (body: unknown, status = 200) => Response.json(body, { status });

function cli(
  argv: string[],
  fetch: Fetch,
  over: Partial<Io> = {},
): Promise<{ code: number; out: string[]; err: string[] }> & {
  out: string[];
  err: string[];
} {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = {
    env: { STATOSS_URL: "https://statoss.test", STATOSS_API_KEY: KEY },
    cwd: mkdtempSync(join(tmpdir(), "statoss-logs-")),
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    interactive: false,
    ask: async () => "",
    fetch,
    sleep: async () => {},
    ...over,
  };
  const ran = run(argv, io).then((code) => ({ code, out, err }));
  return Object.assign(ran, { out, err });
}

describe("statoss logs search", () => {
  it("sends the search, the filters and the span, and prints each line", async () => {
    const { fetch, calls } = fake([
      json({
        logs: [
          line({ body: "Card declined", level: "error", severity: 17 }),
          line({ service: null, body: "No service" }),
        ],
        cursor: null,
      }),
    ]);
    const ran = await cli(
      [
        "logs",
        "search",
        "level:>=warn",
        '"timed out"',
        "--app",
        "web,api",
        "-e",
        "production",
        "--since",
        "1h",
      ],
      fetch,
    );
    expect(ran.code).toBe(0);
    expect(calls).toEqual([
      {
        path: "/api/v1/logs",
        params: {
          q: 'level:>=warn "timed out"',
          apps: "web,api",
          environment: "production",
          range: "1h",
          limit: "100",
        },
        auth: `Bearer ${KEY}`,
      },
    ]);
    expect(ran.out).toEqual([
      "2026-10-08T11:59:58.123Z error checkout Card declined",
      "2026-10-08T11:59:58.123Z info  web No service",
    ]);
    expect(ran.err).toEqual([]);
    expect(JSON.stringify(ran)).not.toContain(KEY);
  });

  it("follows the cursor until --limit lines are printed", async () => {
    const page = (n: number, from: number) =>
      Array.from({ length: n }, (_, i) => line({ body: `line ${from + i}` }));
    const { fetch, calls } = fake([
      json({ logs: page(100, 0), cursor: "c1" }),
      json({ logs: page(100, 100), cursor: "c2" }),
      json({ logs: page(50, 200), cursor: "c3" }),
    ]);
    const ran = await cli(
      ["logs", "search", "paid", "--limit", "250", "--since", "15m"],
      fetch,
    );
    expect(ran.code).toBe(0);
    expect(ran.out).toHaveLength(250);
    expect(ran.out[249]).toContain("line 249");
    expect(calls.map((c) => [c.params.cursor, c.params.limit])).toEqual([
      [undefined, "100"],
      ["c1", "100"],
      ["c2", "50"],
    ]);
    expect(calls[0].params.from).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect(calls[0].params.to).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect(calls[0].params.range).toBeUndefined();
  });

  it("prints JSON lines with --json, and says when nothing matched", async () => {
    const one = line({ body: "Paid", attributes: { orderId: 7 } });
    const { fetch } = fake([
      json({ logs: [one], cursor: null }),
      json({ logs: [], cursor: null }),
      json({ logs: [], cursor: null }),
    ]);
    const asJson = await cli(["logs", "search", "paid", "--json"], fetch);
    expect(asJson.out.map((l) => JSON.parse(l))).toEqual([one]);
    const none = await cli(["logs", "search", "nothing"], fetch);
    expect(none.out).toEqual([]);
    expect(none.err).toEqual(["No lines found."]);
    const noneJson = await cli(["logs", "search", "nothing", "--json"], fetch);
    expect(noneJson.err).toEqual([]);
  });

  it("takes the config's app, and a read key", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "statoss-logs-config-"));
    writeFileSync(join(cwd, "statoss.config.json"), '{ "app": "shop" }');
    const { fetch, calls } = fake([json({ logs: [], cursor: null })]);
    await cli(["logs", "search", "x"], fetch, { cwd });
    expect(calls[0].params.apps).toBe("shop");
  });

  it("refuses a bad --since or --limit, a missing query or key, before asking", async () => {
    const { fetch, calls } = fake([]);
    const bad = async (argv: string[], env?: Io["env"]) =>
      (await cli(argv, fetch, env ? { env } : {})).err;
    expect(await bad(["logs", "search", "x", "--since", "soon"])).toEqual([
      "--since takes a span such as 15m, 1h or 7d, or a time such as 2026-10-08T09:00:00Z; not soon.",
    ]);
    expect(await bad(["logs", "search", "x", "--since", "32d"])).toEqual([
      "A search covers at most 31 days.",
    ]);
    expect(await bad(["logs", "search", "x", "--since", "999999d"])).toEqual([
      "A search covers at most 31 days.",
    ]);
    expect(await bad(["logs", "search", "x", "--since", "745h"])).toEqual([
      "A search covers at most 31 days.",
    ]);
    expect(await bad(["logs", "search", "x", "--limit", "0"])).toEqual([
      "--limit is a whole number from 1 to 1000; not 0.",
    ]);
    expect(await bad(["logs", "search", "x", "-n", "1001"])).toEqual([
      "--limit is a whole number from 1 to 1000; not 1001.",
    ]);
    expect(await bad(["logs", "search"])).toEqual([
      "statoss logs search needs <query>.",
    ]);
    expect(await bad(["logs", "search", "x"], {})).toEqual([
      "Set STATOSS_API_KEY to an API key, or pass --key.",
    ]);
    expect(await bad(["logs", "tail", "--since", "1h"])).toEqual([
      "statoss logs tail has no --since.",
    ]);
    expect(calls).toEqual([]);
  });

  it("says so when the answer holds no list of lines", async () => {
    const { fetch } = fake([json({ lines: [] })]);
    const ran = await cli(["logs", "search", "x"], fetch);
    expect(ran.code).toBe(1);
    expect(ran.err).toEqual(["StatOSS answered without a list of lines."]);
  });

  it("says what the API refused", async () => {
    const { fetch } = fake([
      json(
        {
          error: {
            code: "bad_query",
            message: "level takes trace, debug, info, warn, error or fatal.",
          },
        },
        400,
      ),
    ]);
    const ran = await cli(["logs", "search", "level:loud"], fetch);
    expect(ran.code).toBe(1);
    expect(ran.err).toEqual([
      "level takes trace, debug, info, warn, error or fatal.",
    ]);
  });
});

describe("statoss logs tail", () => {
  it("prints the newest lines, then the lines after them every 2 seconds, until Ctrl-C", async () => {
    const stop = new AbortController();
    const slept: number[] = [];
    const { fetch, calls } = fake([
      json({
        logs: [line({ body: "one" }), line({ body: "two" })],
        after: "a1",
      }),
      json({ logs: [], after: "a1" }),
      json({ logs: [line({ body: "three" })], after: "a2" }),
    ]);
    const ran = await cli(
      ["logs", "tail", "service:checkout", "--app=web"],
      fetch,
      {
        signal: stop.signal,
        sleep: async (ms) => {
          slept.push(ms);
          if (slept.length === 3) stop.abort();
        },
      },
    );
    expect(ran.code).toBe(0);
    expect(calls.map((c) => c.path)).toEqual([
      "/api/v1/logs/tail",
      "/api/v1/logs/tail",
      "/api/v1/logs/tail",
    ]);
    expect(calls.map((c) => c.params)).toEqual([
      { q: "service:checkout", apps: "web" },
      { q: "service:checkout", apps: "web", after: "a1" },
      { q: "service:checkout", apps: "web", after: "a1" },
    ]);
    expect(slept).toEqual([TAIL_EVERY_MS, TAIL_EVERY_MS, TAIL_EVERY_MS]);
    expect(ran.out.map((l) => l.split(" ").pop())).toEqual([
      "one",
      "two",
      "three",
    ]);
  });

  it("ends at once when Ctrl-C comes during a request", async () => {
    const stop = new AbortController();
    const { fetch, calls } = fake([
      json({ logs: [], after: "a1" }),
      () => {
        stop.abort();
        return Object.assign(new Error("This operation was aborted"), {
          name: "AbortError",
        });
      },
    ]);
    const ran = await cli(["logs", "tail"], fetch, { signal: stop.signal });
    expect(ran.code).toBe(0);
    expect(calls).toHaveLength(2);
    expect(ran.err).toEqual([]);
  });

  it("keeps going through the network's and the server's trouble, once said", async () => {
    const stop = new AbortController();
    const refused = () =>
      Object.assign(new TypeError("fetch failed"), {
        cause: { code: "ECONNREFUSED" },
      });
    const unavailable = () =>
      json({ error: { code: "unavailable", message: "Try again." } }, 503);
    // Each poll is tried three times before it counts as failed.
    const { fetch } = fake([
      refused(),
      refused(),
      refused(),
      refused(),
      refused(),
      refused(),
      unavailable(),
      unavailable(),
      unavailable(),
      () => {
        stop.abort();
        return json({ logs: [line({ body: "back" })], after: "a1" });
      },
    ]);
    const ran = await cli(["logs", "tail"], fetch, { signal: stop.signal });
    expect(ran.code).toBe(0);
    expect(ran.err).toEqual([
      "Could not reach statoss.test: ECONNREFUSED Trying again every 2 seconds.",
      "Reached StatOSS again.",
    ]);
    expect(ran.out).toHaveLength(1);
  });

  it("ends on a refusal, such as a bad key", async () => {
    const { fetch } = fake([
      json({ error: { code: "unauthorized", message: "No such key." } }, 401),
    ]);
    const ran = await cli(["logs", "tail"], fetch, {
      signal: new AbortController().signal,
    });
    expect(ran.code).toBe(1);
    expect(ran.err).toEqual(["No such key."]);
  });

  it("colours the level on a terminal", async () => {
    const stop = new AbortController();
    const { fetch } = fake([
      json({
        logs: [
          line({ level: "fatal", severity: 21, body: "Down" }),
          line({ level: "payment-failed", severity: 17, body: "Declined" }),
          line({ level: "warn", severity: 13, body: "Slow" }),
          line({ level: "debug", severity: 5, body: "Entered" }),
        ],
        after: "a1",
      }),
    ]);
    const ran = await cli(["logs", "tail"], fetch, {
      color: true,
      signal: stop.signal,
      sleep: async () => stop.abort(),
    });
    expect(ran.out).toEqual([
      "\u001b[2m2026-10-08T11:59:58.123Z\u001b[0m \u001b[1;31mfatal\u001b[0m \u001b[1mcheckout\u001b[0m Down",
      "\u001b[2m2026-10-08T11:59:58.123Z\u001b[0m \u001b[31mpayment-failed\u001b[0m \u001b[1mcheckout\u001b[0m Declined",
      "\u001b[2m2026-10-08T11:59:58.123Z\u001b[0m \u001b[33mwarn \u001b[0m \u001b[1mcheckout\u001b[0m Slow",
      "\u001b[2m2026-10-08T11:59:58.123Z\u001b[0m \u001b[2mdebug\u001b[0m \u001b[1mcheckout\u001b[0m Entered",
    ]);
  });
});

describe("printing a line", () => {
  it("shows control characters instead of obeying them", () => {
    expect(printable("a\u001b[2Jb\rc\u0007\td\ne")).toBe(
      "a\\u001b[2Jb\\u000dc\\u0007\td\ne",
    );
    expect(
      formatLine(
        line({ body: "\u001b]0;owned\u0007", service: "\u001b[31mx" }),
        false,
      ),
    ).toBe(
      "2026-10-08T11:59:58.123Z info  \\u001b[31mx \\u001b]0;owned\\u0007",
    );
  });

  it("escapes DEL and the C1 controls in --json too, which JSON leaves raw", async () => {
    const hostile = line({
      body: "a\u009b2Jb\u0085c\u007fd\u001b[31me f",
      attributes: { k: "\u0090x\u009c" },
    });
    const printed = jsonLine(hostile);
    expect(printed).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    expect(printed).toContain(
      '"body":"a\\u009b2Jb\\u0085c\\u007fd\\u001b[31me f"',
    );
    expect(printed).toContain('"k":"\\u0090x\\u009c"');
    expect(JSON.parse(printed)).toEqual(hostile);

    const stop = new AbortController();
    const { fetch } = fake([json({ logs: [hostile], cursor: null })]);
    const ran = await cli(["logs", "search", "x", "--json"], fetch, {
      signal: stop.signal,
    });
    expect(ran.out).toEqual([printed]);
  });
});

describe("--since", () => {
  it("reads a range, a span and a time", () => {
    expect(sinceParams(undefined, NOW)).toEqual({ range: "24h" });
    expect(sinceParams("7d", NOW)).toEqual({ range: "7d" });
    expect(sinceParams("90m", NOW)).toEqual({
      from: "2026-10-08T10:30:00.000Z",
      to: "2026-10-08T12:00:00.000Z",
    });
    expect(sinceParams("2026-10-08T09:00:00Z", NOW)).toEqual({
      from: "2026-10-08T09:00:00.000Z",
      to: "2026-10-08T12:00:00.000Z",
    });
    expect(() => sinceParams("2026-10-09", NOW)).toThrow(
      "--since is in the future.",
    );
  });

  it("takes up to 31 days and refuses more, as the API does", () => {
    expect(sinceParams("31d", NOW)).toEqual({
      from: "2026-09-07T12:00:00.000Z",
      to: "2026-10-08T12:00:00.000Z",
    });
    expect(sinceParams("744h", NOW)).toEqual(sinceParams("31d", NOW));
    expect(() => sinceParams("32d", NOW)).toThrow(
      "A search covers at most 31 days.",
    );
    expect(() => sinceParams("999999d", NOW)).toThrow(
      "A search covers at most 31 days.",
    );
    expect(() => sinceParams("2026-09-07T11:59:59Z", NOW)).toThrow(
      "A search covers at most 31 days.",
    );
  });
});
