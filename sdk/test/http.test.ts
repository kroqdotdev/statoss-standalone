// End to end: the SDK's own fetch transport against a local HTTP server.
import { spawn } from "node:child_process";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { captureException, captureMessage, flush, init } from "../src/index.js";
import { describeRuntime } from "../src/runtime.js";
import { userAgents } from "./fixtures/stacks.js";
import { KEY, NO_INTEGRATIONS, parseBody, reset } from "./helpers.js";

interface Received {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

let server: http.Server;
let received: Received[] = [];
let dsn = "";

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      received.push({
        method: req.method ?? "",
        url: req.url ?? "",
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  dsn = `http://${KEY}@127.0.0.1:${(server.address() as AddressInfo).port}/42`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

const NOW = "2026-10-07T09:00:00.000Z";
const TIMESTAMP = Date.parse(NOW) / 1000;
const SDK = {
  name: "statoss.javascript",
  version: "0.5.0",
  integrations: ["Dedupe"],
  packages: [{ name: "npm:@statoss/sdk", version: "0.5.0" }],
};

beforeEach(() => {
  received = [];
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(NOW));
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  await reset();
});

function envelopeHeader(eventId: string): string {
  return `{"event_id":"${eventId}","sent_at":"${NOW}","dsn":"${dsn}","sdk":{"name":"statoss.javascript","version":"0.5.0"}}`;
}

describe("header mode (Node, Bun, Deno, edge)", () => {
  beforeEach(() => {
    init({
      dsn,
      release: "shop@2.3.1",
      serverName: "web-1",
      levels: { "slow-job": "warning" },
      integrations: { ...NO_INTEGRATIONS, dedupe: true },
    });
  });

  const contexts = () => describeRuntime("node").contexts;

  it("sends an exception, byte for byte", async () => {
    const error = new TypeError(
      "Cannot read properties of undefined (reading 'id')",
    );
    error.stack = [
      "TypeError: Cannot read properties of undefined (reading 'id')",
      "    at loadUser (/srv/app/src/users.js:14:22)",
      "    at async handler (/srv/app/src/routes.js:8:5)",
      "    at Layer.handle (/srv/app/node_modules/express/lib/router/layer.js:95:5)",
    ].join("\n");
    const id = captureException(error, {
      tags: { route: "/orders/:id" },
      user: { id: "u_123" },
    });
    expect(await flush()).toBe(true);

    expect(received).toHaveLength(1);
    const [request] = received;
    expect(request.method).toBe("POST");
    expect(request.url).toBe("/api/42/envelope/");
    expect(request.headers["content-type"]).toBe(
      "application/x-sentry-envelope",
    );
    expect(request.headers["x-sentry-auth"]).toBe(
      `Sentry sentry_version=7, sentry_key=${KEY}, sentry_client=statoss.javascript/0.5.0`,
    );
    const event = {
      event_id: id,
      timestamp: TIMESTAMP,
      platform: "node",
      level: "error",
      server_name: "web-1",
      environment: "production",
      release: "shop@2.3.1",
      exception: {
        values: [
          {
            type: "TypeError",
            value: "Cannot read properties of undefined (reading 'id')",
            mechanism: { type: "generic", handled: true },
            stacktrace: {
              frames: [
                {
                  filename: "/srv/app/node_modules/express/lib/router/layer.js",
                  abs_path: "/srv/app/node_modules/express/lib/router/layer.js",
                  function: "Layer.handle",
                  lineno: 95,
                  colno: 5,
                  in_app: false,
                },
                {
                  filename: "/srv/app/src/routes.js",
                  abs_path: "/srv/app/src/routes.js",
                  function: "handler",
                  lineno: 8,
                  colno: 5,
                  in_app: true,
                },
                {
                  filename: "/srv/app/src/users.js",
                  abs_path: "/srv/app/src/users.js",
                  function: "loadUser",
                  lineno: 14,
                  colno: 22,
                  in_app: true,
                },
              ],
            },
          },
        ],
      },
      tags: { route: "/orders/:id" },
      contexts: contexts(),
      user: { id: "u_123" },
      sdk: SDK,
    };
    expect(request.body).toBe(
      `${envelopeHeader(id)}\n{"type":"event"}\n${JSON.stringify(event)}`,
    );
  });

  it("sends a message with a custom level and a category, byte for byte", async () => {
    const id = captureMessage("Nightly export finished late", {
      level: "slow-job",
      category: "jobs.export",
      extra: { minutes: 42 },
    });
    await flush();
    const event = {
      event_id: id,
      timestamp: TIMESTAMP,
      platform: "node",
      level: "warning",
      server_name: "web-1",
      environment: "production",
      release: "shop@2.3.1",
      message: "Nightly export finished late",
      tags: { "statoss.level": "slow-job", "statoss.category": "jobs.export" },
      extra: { minutes: 42 },
      contexts: contexts(),
      sdk: SDK,
    };
    expect(received[0].body).toBe(
      `${envelopeHeader(id)}\n{"type":"event"}\n${JSON.stringify(event)}`,
    );
  });
});

describe("query mode (browsers)", () => {
  beforeEach(() => {
    vi.stubGlobal("window", globalThis);
    vi.stubGlobal("document", {});
    vi.stubGlobal("navigator", { userAgent: userAgents.firefox });
    vi.stubGlobal("location", {
      href: "https://shop.example.com/cart?step=2&token=abc#pay",
    });
    init({
      dsn,
      release: "web@5.0.0",
      integrations: { ...NO_INTEGRATIONS, dedupe: true },
    });
  });

  const request = {
    url: "https://shop.example.com/cart?step=2&token=[Filtered]",
    headers: { "User-Agent": userAgents.firefox },
  };
  const contexts = {
    browser: { name: "Firefox", version: "155.0" },
    os: { name: "Linux" },
  };

  function expectQueryAuth(r: Received) {
    expect(r.url).toBe(
      `/api/42/envelope/?sentry_version=7&sentry_key=${KEY}&sentry_client=statoss.javascript%2F0.5.0`,
    );
    expect(r.headers["content-type"]).toBe("text/plain;charset=UTF-8");
    expect(r.headers["x-sentry-auth"]).toBeUndefined();
  }

  it("sends an exception with the key in the query, byte for byte", async () => {
    const error = new Error("Payment widget failed");
    error.stack =
      "Error: Payment widget failed\n    at pay (https://shop.example.com/static/js/main.8f3a2b1c.js:2:345)";
    const id = captureException(error);
    await flush();
    expectQueryAuth(received[0]);
    const event = {
      event_id: id,
      timestamp: TIMESTAMP,
      platform: "javascript",
      level: "error",
      environment: "production",
      release: "web@5.0.0",
      exception: {
        values: [
          {
            type: "Error",
            value: "Payment widget failed",
            mechanism: { type: "generic", handled: true },
            stacktrace: {
              frames: [
                {
                  filename: "/static/js/main.8f3a2b1c.js",
                  abs_path:
                    "https://shop.example.com/static/js/main.8f3a2b1c.js",
                  function: "pay",
                  lineno: 2,
                  colno: 345,
                  in_app: true,
                },
              ],
            },
          },
        ],
      },
      contexts,
      request,
      sdk: SDK,
    };
    expect(received[0].body).toBe(
      `${envelopeHeader(id)}\n{"type":"event"}\n${JSON.stringify(event)}`,
    );
  });

  it("sends a message with the key in the query, byte for byte", async () => {
    const id = captureMessage("Coupon rejected", "warning");
    await flush();
    expectQueryAuth(received[0]);
    const event = {
      event_id: id,
      timestamp: TIMESTAMP,
      platform: "javascript",
      level: "warning",
      environment: "production",
      release: "web@5.0.0",
      message: "Coupon rejected",
      contexts,
      request,
      sdk: SDK,
    };
    expect(received[0].body).toBe(
      `${envelopeHeader(id)}\n{"type":"event"}\n${JSON.stringify(event)}`,
    );
  });
});

describe("a real Node process", () => {
  const script = fileURLToPath(new URL("./fixtures/crash.ts", import.meta.url));
  const root = fileURLToPath(new URL("../../", import.meta.url));

  function run(
    mode: string,
    nodeFlags: string[] = [],
  ): Promise<{ code: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve) => {
      const child = spawn(
        process.execPath,
        [...nodeFlags, "--import", "tsx", script],
        {
          cwd: root,
          env: {
            ...process.env,
            NODE_OPTIONS: "",
            STATOSS_DSN: dsn,
            CRASH_MODE: mode,
          },
        },
      );
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
      child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    });
  }

  beforeEach(() => {
    vi.useRealTimers();
  });

  const events = () =>
    received.flatMap((r) =>
      parseBody(r.body)
        .items.filter(([h]) => h.type === "event")
        .map(([, e]) => e),
    );

  it(
    "sends an uncaught exception, prints it and exits 1",
    { timeout: 30_000 },
    async () => {
      const result = await run("crash");
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("Error: crash in a timer");
      expect(events()).toHaveLength(1);
      expect(events()[0]).toMatchObject({
        level: "fatal",
        release: "crash-test@1.0.0",
        exception: {
          values: [
            {
              value: "crash in a timer",
              mechanism: { type: "onuncaughtexception", handled: false },
            },
          ],
        },
        sdk: { integrations: ["GlobalHandlers", "Dedupe"] },
      });
    },
  );

  it(
    "leaves the exit to the app's own handler",
    { timeout: 30_000 },
    async () => {
      const result = await run("own-handler");
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("app handled: crash in a timer");
      expect(events()).toHaveLength(1);
    },
  );

  it(
    "exits 1 after an uncaught exception even when sending never finishes",
    { timeout: 30_000 },
    async () => {
      const result = await run("hang");
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("Error: crash in a timer");
      expect(events()).toHaveLength(0);
    },
  );

  const rejection = (level: string) => ({
    level,
    exception: {
      values: [
        {
          value: "nobody awaited this",
          mechanism: { type: "onunhandledrejection", handled: false },
        },
      ],
    },
  });

  it(
    "sends an unhandled rejection and exits 1, as Node's default throw mode does",
    { timeout: 30_000 },
    async () => {
      const result = await run("rejection");
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("nobody awaited this");
      expect(result.stdout).not.toContain("still running");
      expect(events()).toHaveLength(1);
      expect(events()[0]).toMatchObject(rejection("fatal"));
    },
  );

  it(
    "keeps running with --unhandled-rejections=warn",
    { timeout: 30_000 },
    async () => {
      const result = await run("rejection", ["--unhandled-rejections=warn"]);
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("still running");
      expect(events()[0]).toMatchObject(rejection("error"));
    },
  );

  it(
    "keeps running but exits 1 with --unhandled-rejections=warn-with-error-code",
    { timeout: 30_000 },
    async () => {
      const result = await run("rejection", [
        "--unhandled-rejections=warn-with-error-code",
      ]);
      expect(result.code).toBe(1);
      expect(result.stdout).toContain("still running");
      expect(events()[0]).toMatchObject(rejection("error"));
    },
  );

  it(
    "sends it once with --unhandled-rejections=strict and exits 1",
    { timeout: 30_000 },
    async () => {
      const result = await run("rejection", ["--unhandled-rejections=strict"]);
      expect(result.code).toBe(1);
      expect(events()).toHaveLength(1);
      expect(events()[0]).toMatchObject(rejection("fatal"));
    },
  );

  it(
    "leaves a rejection to the app's own unhandledRejection listener",
    { timeout: 30_000 },
    async () => {
      const result = await run("rejection-own-listener");
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("app handled: nobody awaited this");
      expect(result.stdout).toContain("still running");
      expect(events()[0]).toMatchObject(rejection("error"));
    },
  );

  it(
    "passes a rejection to the app's uncaughtException listener, as Node does",
    { timeout: 30_000 },
    async () => {
      const result = await run("rejection-to-uncaught-listener");
      expect(result.code).toBe(0);
      expect(result.stdout).toContain(
        "app handled: nobody awaited this (unhandledRejection)",
      );
      expect(events()).toHaveLength(1);
      expect(events()[0]).toMatchObject(rejection("error"));
    },
  );
});
