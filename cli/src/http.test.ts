import { describe, expect, it } from "vitest";
import { baseUrl, Client, type Fetch } from "./http.ts";

const KEY = "sk_live_secret_never_printed";

type Answer = Response | Error;

function client(answers: Answer[], url = "https://statoss.test") {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const slept: number[] = [];
  const fetch: Fetch = async (input, init) => {
    calls.push({ url: String(input), init: init ?? {} });
    const next = answers.shift();
    if (!next) throw new Error("no more answers");
    if (next instanceof Error) throw next;
    return next;
  };
  const c = new Client({
    url: baseUrl(url, "--url"),
    key: KEY,
    fetch,
    sleep: async (ms) => {
      slept.push(ms);
    },
  });
  return { c, calls, slept };
}

const json = (
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
) => Response.json(body, { status, headers });

function refused(): Error {
  return Object.assign(new TypeError("fetch failed"), {
    cause: { code: "ECONNREFUSED" },
  });
}

describe("the client", () => {
  it("sends the key as a bearer token and JSON as JSON, under the address's path", async () => {
    const { c, calls } = client(
      [json({ ok: 1 })],
      "https://example.test/statoss/",
    );
    expect(
      await c.request("POST", "/api/v1/apps/web/schema/plan", {
        json: { a: 1 },
      }),
    ).toEqual({ ok: 1 });
    expect(calls[0].url).toBe(
      "https://example.test/statoss/api/v1/apps/web/schema/plan",
    );
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers.authorization).toBe(`Bearer ${KEY}`);
    expect(headers["content-type"]).toBe("application/json");
    expect(headers["user-agent"]).toMatch(/^statoss-cli\/\d/);
    expect(calls[0].init.body).toBe('{"a":1}');
  });

  it("reads both kinds of error, and an answer that is not JSON", async () => {
    const { c } = client([
      json(
        { error: { code: "read_only", message: "This key can only read." } },
        403,
      ),
      json({ detail: "No app with the slug web for this key." }, 404),
      new Response("<html>Bad gateway</html>", {
        status: 502,
        statusText: "Bad Gateway",
      }),
      new Response("<html>ok</html>", { status: 200 }),
    ]);
    await expect(c.request("GET", "/a")).rejects.toThrow(
      "This key can only read.",
    );
    await expect(c.request("GET", "/a")).rejects.toThrow(
      "No app with the slug web for this key.",
    );
    await expect(c.request("GET", "/a")).rejects.toThrow(
      "statoss.test answered 502 Bad Gateway.",
    );
    await expect(c.request("GET", "/a")).rejects.toThrow(
      "statoss.test did not answer with JSON.",
    );
  });

  it("waits out the rate limit, as long as the server asks", async () => {
    const { c, slept, calls } = client([
      json(
        { error: { message: "The limit is 120 requests a minute per key." } },
        429,
        {
          "retry-after": "3",
        },
      ),
      json({ ok: 1 }),
    ]);
    expect(
      await c.request("POST", "/api/v1/apps/web/schema/apply", { json: {} }),
    ).toEqual({
      ok: 1,
    });
    expect(slept).toEqual([3000]);
    expect(calls).toHaveLength(2);
  });

  it("tries again after a network error or a 503 only what is safe to send twice", async () => {
    const safe = client([refused(), json({}, 503), json({ ok: 1 })]);
    expect(await safe.c.request("GET", "/a", { idempotent: true })).toEqual({
      ok: 1,
    });
    expect(safe.slept).toEqual([1000, 2000]);
    const once = client([refused()]);
    const err = await once.c.request("POST", "/deploys").catch((e: Error) => e);
    expect((err as Error).message).toBe(
      "Could not reach statoss.test: ECONNREFUSED",
    );
    const gateway = client([json({ detail: "Down." }, 503)]);
    await expect(gateway.c.request("POST", "/deploys")).rejects.toThrow(
      "Down.",
    );
    // Three tries at most.
    const down = client([refused(), refused(), refused()]);
    await expect(
      down.c.request("GET", "/a", { idempotent: true }),
    ).rejects.toThrow("Could not reach statoss.test: ECONNREFUSED");
  });

  it("never puts the key in what it says", async () => {
    const { c } = client([refused()]);
    const err = (await c.request("GET", "/a").catch((e: Error) => e)) as Error;
    expect(err.message).not.toContain(KEY);
  });

  it("finds why fetch failed under its cause", async () => {
    const tried = Object.assign(new TypeError("fetch failed"), {
      cause: { errors: [{}, { code: "ENETUNREACH" }] },
    });
    const bad = Object.assign(new TypeError("fetch failed"), {
      cause: new Error("bad port"),
    });
    const { c } = client([tried, bad]);
    await expect(c.request("POST", "/a")).rejects.toThrow(
      "Could not reach statoss.test: ENETUNREACH",
    );
    await expect(c.request("POST", "/a")).rejects.toThrow(
      "Could not reach statoss.test: bad port",
    );
  });

  it("takes only an http or https address", () => {
    expect(baseUrl("https://status.example.com/?x=1#y", "--url").href).toBe(
      "https://status.example.com/",
    );
    expect(() => baseUrl("status.example.com", "STATOSS_URL")).toThrow(
      "STATOSS_URL is not an address: status.example.com",
    );
    expect(() => baseUrl("ftp://status.example.com", "--url")).toThrow(
      "--url must start with https://.",
    );
  });
});
