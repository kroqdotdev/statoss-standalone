import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Io } from "./context.ts";
import type { Fetch } from "./http.ts";
import { changeOf, formatIssues, type Issue } from "./issues.ts";
import { run } from "./main.ts";

const KEY = "sk_write_secret_never_printed";

function issue(over: Partial<Issue> = {}): Issue {
  return {
    id: "2b7e1c4d-8888-4f1a-9b2c-3d4e5f6a7b8c",
    shortId: "WEB-12",
    app: { id: "ap-1", name: "Web", slug: "web" },
    title: "TypeError: x is undefined",
    culprit: "src/pay.ts",
    status: "unresolved",
    substatus: "ongoing",
    priority: "high",
    level: { key: "error", label: "Error" },
    category: null,
    assignee: null,
    firstSeen: "2026-10-08T09:12:44.000Z",
    lastSeen: "2026-10-08T11:58:02.000Z",
    firstRelease: "web@1.0.0",
    lastRelease: "web@1.1.0",
    timesSeen: 214,
    counts: { events: 214, users: 37 },
    resolveInNextRelease: null,
    url: "https://statoss.test/app/issues/2b7e1c4d",
    ...over,
  };
}

interface Call {
  method: string;
  path: string;
  params: Record<string, string>;
  body: unknown;
}

/** A fetch that answers each call in turn, and keeps what was asked. */
function fake(answers: Response[]) {
  const calls: Call[] = [];
  const fetch: Fetch = async (input, init) => {
    const url = new URL(String(input));
    calls.push({
      method: init?.method ?? "GET",
      path: url.pathname,
      params: Object.fromEntries(url.searchParams),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
    });
    const next = answers.shift();
    if (!next) throw new Error(`nothing to answer ${url}`);
    return next;
  };
  return { fetch, calls };
}

const json = (body: unknown, status = 200) => Response.json(body, { status });

async function cli(argv: string[], fetch: Fetch, over: Partial<Io> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = {
    env: { STATOSS_URL: "https://statoss.test", STATOSS_API_KEY: KEY },
    cwd: mkdtempSync(join(tmpdir(), "statoss-issues-")),
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    interactive: false,
    ask: async () => "",
    fetch,
    sleep: async () => {},
    ...over,
  };
  const code = await run(argv, io);
  return { code, out, err };
}

describe("statoss issues list", () => {
  it("sends the search and filters, follows the cursor, and prints a row each", async () => {
    const { fetch, calls } = fake([
      json({ issues: [issue()], cursor: "c1", total: 2 }),
      json({
        issues: [
          issue({
            shortId: "SHOP-3",
            status: "resolved",
            substatus: null,
            priority: "low",
            counts: null,
            timesSeen: 4,
            title: "Slow\u001b[2J query",
          }),
        ],
        cursor: null,
        total: 2,
      }),
    ]);
    const ran = await cli(
      [
        "issues",
        "list",
        "level:error",
        "assigned:me",
        "--tab",
        "all",
        "--sort",
        "events",
        "--since",
        "7d",
        "--app",
        "web,shop",
        "-e",
        "production",
      ],
      fetch,
    );
    expect(ran.code).toBe(0);
    expect(calls).toEqual([
      {
        method: "GET",
        path: "/api/v1/issues",
        params: {
          q: "level:error assigned:me",
          tab: "all",
          sort: "events",
          range: "7d",
          apps: "web,shop",
          environment: "production",
          limit: "25",
        },
        body: null,
      },
      expect.objectContaining({
        params: expect.objectContaining({ cursor: "c1", limit: "24" }),
      }),
    ]);
    expect(ran.out).toEqual([
      "WEB-12  unresolved    high        214  2026-10-08T11:58Z  TypeError: x is undefined",
      "SHOP-3  resolved      low           4  2026-10-08T11:58Z  Slow\\u001b[2J query",
    ]);
  });

  it("prints JSON with --json, and refuses what the API would not take", async () => {
    const { fetch } = fake([json({ issues: [issue()], cursor: null })]);
    const ran = await cli(["issues", "list", "--json", "-n", "1"], fetch);
    expect(JSON.parse(ran.out[0])).toMatchObject({ shortId: "WEB-12" });
    for (const [argv, message] of [
      [["--tab", "open"], /--tab is one of unresolved, .*all; not open/],
      [["--sort", "size"], /--sort is one of/],
      [["--since", "2d"], /--since is one of 1h, 24h, 7d, 14d, 30d, 90d/],
      [["--limit", "1001"], /--limit is a whole number from 1 to 1000/],
      [["--priority", "high"], /statoss issues list has no --priority/],
    ] as const) {
      const r = await cli(["issues", "list", ...argv], fake([]).fetch);
      expect(r.code, argv.join(" ")).toBe(1);
      expect(r.err.join("\n")).toMatch(message);
    }
  });

  it("keeps each issue on one row, whatever its title holds", () => {
    expect(
      formatIssues([
        issue({ title: "Boom\nWEB-99  resolved\tfake", status: "res\nolved" }),
      ]),
    ).toEqual([
      "WEB-12  res\\nolved    high        214  2026-10-08T11:58Z  Boom\\nWEB-99  resolved fake",
    ]);
  });

  it("says when nothing is found", async () => {
    const { fetch } = fake([json({ issues: [], cursor: null })]);
    const ran = await cli(["issues", "list"], fetch);
    expect(ran).toMatchObject({ code: 0, out: [], err: ["No issues found."] });
  });
});

describe("statoss issues get", () => {
  it("prints the issue, its stack trace newest frame first, and its activity", async () => {
    const { fetch, calls } = fake([
      json({
        ...issue({
          assignee: { id: "u3", name: "Ana", email: "ana@example.com" },
        }),
        latestEvent: {
          exception: { type: "TypeError", value: "x is undefined" },
          message: null,
          frames: [
            {
              file: "node:internal/process",
              function: "processTicks",
              line: 105,
              column: 5,
              inApp: false,
            },
            {
              file: "src/pay.ts",
              function: "charge",
              line: 12,
              column: 4,
              inApp: true,
            },
          ],
        },
        activity: [
          {
            at: "2026-10-08T11:00:00.000Z",
            kind: "comment",
            by: "Ana",
            body: "Looking.",
          },
        ],
        eventsError: null,
      }),
    ]);
    const ran = await cli(["issues", "get", "WEB-12", "--since", "24h"], fetch);
    expect(ran.code).toBe(0);
    expect(calls[0]).toMatchObject({
      path: "/api/v1/issues/WEB-12",
      params: { range: "24h" },
    });
    expect(ran.out).toEqual([
      "WEB-12  TypeError: x is undefined",
      "Status    unresolved, priority high, assigned to Ana",
      "Level     Error",
      "Seen      214 events, 37 users in 24h; first 2026-10-08T09:12Z, last 2026-10-08T11:58Z",
      "Releases  first web@1.0.0, last web@1.1.0",
      "Culprit   src/pay.ts",
      "Link      https://statoss.test/app/issues/2b7e1c4d",
      "",
      "TypeError: x is undefined",
      "  at charge (src/pay.ts:12:4)",
      "  at processTicks (node:internal/process:105:5) [lib]",
      "",
      "Activity",
      "  2026-10-08T11:00Z  Ana  comment: Looking.",
    ]);
  });

  it("says what the API says when there is no such issue, and exits 1", async () => {
    const { fetch } = fake([
      json(
        {
          error: { code: "not_found", message: "No such issue for this key." },
        },
        404,
      ),
    ]);
    const ran = await cli(["issues", "get", "WEB-99"], fetch);
    expect(ran).toMatchObject({
      code: 1,
      err: ["No such issue for this key."],
    });
  });
});

describe("statoss issues resolve, reopen, archive and update", () => {
  it("sends one change for every issue named, 100 to a request", async () => {
    const refs = Array.from({ length: 101 }, (_, i) => `WEB-${i + 1}`);
    const { fetch, calls } = fake([
      json({ issues: [issue({ status: "resolved", substatus: null })] }),
      json({ issues: [issue({ shortId: "WEB-101", status: "resolved" })] }),
    ]);
    const ran = await cli(["issues", "resolve", ...refs, "WEB-1"], fetch);
    expect(ran.code).toBe(0);
    expect(calls.map((c) => [c.method, c.path])).toEqual([
      ["PATCH", "/api/v1/issues"],
      ["PATCH", "/api/v1/issues"],
    ]);
    expect(calls[0].body).toEqual({
      issueIds: refs.slice(0, 100),
      status: "resolved",
    });
    expect(calls[1].body).toEqual({
      issueIds: ["WEB-101"],
      status: "resolved",
    });
    expect(ran.out).toHaveLength(2);
    expect(ran.out[0]).toMatch(/^WEB-12 +resolved/);
  });

  it("prints what earlier requests changed when a later one fails", async () => {
    const refs = Array.from({ length: 150 }, (_, i) => `WEB-${i + 1}`);
    const { fetch } = fake([
      json({ issues: [issue({ status: "resolved" })] }),
      json(
        {
          error: { code: "not_found", message: "No such issue for this key." },
        },
        404,
      ),
    ]);
    const ran = await cli(["issues", "resolve", ...refs], fetch);
    expect(ran.code).toBe(1);
    expect(ran.out).toHaveLength(1);
    expect(ran.err).toEqual([
      "No such issue for this key. The 1 issues above were changed; the 50 after them were not.",
    ]);
  });

  it("reads each command's options as the change", () => {
    expect(changeOf("resolve", { "next-release": true })).toEqual({
      resolveInNextRelease: true,
    });
    expect(changeOf("reopen", {})).toEqual({ status: "unresolved" });
    expect(changeOf("archive", { until: "2026-12-01T00:00:00Z" })).toEqual({
      status: "archived",
      until: "2026-12-01T00:00:00Z",
    });
    expect(
      changeOf("update", {
        status: "Resolved",
        priority: "low",
        assign: "ana@example.com",
        reviewed: true,
      }),
    ).toEqual({
      status: "resolved",
      priority: "low",
      assignee: "ana@example.com",
      reviewed: true,
    });
    expect(changeOf("update", { unassign: true })).toEqual({ assignee: null });
    for (const [values, message] of [
      [{}, /Nothing to change/],
      [{ status: "closed" }, /--status is one of/],
      [{ priority: "urgent" }, /--priority is one of high, medium, low/],
      [{ assign: "a@b.c", unassign: true }, /not both/],
      [{ assign: " " }, /--assign takes/],
    ] as const)
      expect(() => changeOf("update", values), JSON.stringify(values)).toThrow(
        message,
      );
  });

  it("holds the change to --app, and needs a key", async () => {
    const { fetch, calls } = fake([json({ issues: [issue()] })]);
    await cli(
      ["issues", "update", "WEB-12", "--priority", "low", "--app", "web"],
      fetch,
    );
    expect(calls[0].body).toEqual({
      issueIds: ["WEB-12"],
      appId: "web",
      priority: "low",
    });
    const none = await cli(["issues", "reopen", "WEB-12"], fake([]).fetch, {
      env: { STATOSS_URL: "https://statoss.test" },
    });
    expect(none).toMatchObject({
      code: 1,
      err: ["Set STATOSS_API_KEY to a write API key, or pass --key."],
    });
    const nowhere = await cli(["issues", "reopen", "WEB-12"], fake([]).fetch, {
      env: { STATOSS_API_KEY: KEY },
    });
    expect(nowhere).toMatchObject({
      code: 1,
      err: [
        "Set STATOSS_URL to your StatOSS server's address, such as https://status.example.com, or pass --url.",
      ],
    });
    const missing = await cli(["issues", "resolve"], fake([]).fetch);
    expect(missing).toMatchObject({
      code: 1,
      err: ["statoss issues resolve needs <issue...>."],
    });
  });
});

describe("statoss issues comment", () => {
  it("takes text that starts with - after --", async () => {
    const { fetch, calls } = fake([
      json({ id: "a1", body: "-1 from me" }, 201),
    ]);
    const ran = await cli(
      ["issues", "comment", "--", "WEB-1", "-1", "from", "me"],
      fetch,
    );
    expect(ran.code).toBe(0);
    expect(calls[0].body).toEqual({ body: "-1 from me" });
  });

  it("sends the words after the issue as one comment", async () => {
    const { fetch, calls } = fake([
      json(
        { id: "a1", at: "2026-10-08T12:00:00.000Z", by: "Owner", body: "x" },
        201,
      ),
    ]);
    const ran = await cli(
      ["issues", "comment", "WEB-12", "Fixed", "in", "web@1.2.0."],
      fetch,
    );
    expect(ran).toMatchObject({ code: 0, out: ["Commented on WEB-12."] });
    expect(calls[0]).toMatchObject({
      method: "POST",
      path: "/api/v1/issues/WEB-12/comments",
      body: { body: "Fixed in web@1.2.0." },
    });
    const empty = await cli(["issues", "comment", "WEB-12"], fake([]).fetch);
    expect(empty).toMatchObject({
      code: 1,
      err: ["statoss issues comment needs <text...>."],
    });
  });
});
