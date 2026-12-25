import { promises as dns } from "node:dns";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createServer as createTcpServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  describeTarget,
  headerLines,
  monitorSpec,
  parseHeaderLines,
  parseHeaders,
  runCheck,
} from "./checker";

let server: Server;
let base: string;
/** Connections the test server has accepted. */
let connections = 0;

// The tests' server listens on loopback, which the guard refuses otherwise.
process.env.ALLOW_PRIVATE_TARGETS = "1";

beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.url === "/ok") {
      res.writeHead(200).end("ok");
    } else if (req.url === "/err") {
      res.writeHead(500).end("boom");
    } else if (req.url === "/redirect") {
      res.writeHead(302, { Location: "/ok" }).end();
    } else if (req.url === "/redirect-with-body") {
      res.writeHead(301, { Location: "/ok" }).end("Moved to /ok");
    } else if (req.url === "/redirect-stalls") {
      // Says more body is coming than ever arrives.
      res.writeHead(302, { Location: "/ok", "Content-Length": "100" });
      res.write("Moved");
    } else if (req.url === "/elsewhere") {
      const port = (server.address() as { port: number }).port;
      res.writeHead(302, { Location: `http://other.test:${port}/ok` }).end();
    } else if (req.url === "/headers") {
      res
        .writeHead(200)
        .end(
          `${req.headers["cache-control"] ?? "-"} ${req.headers.pragma ?? "-"}`,
        );
    } else if (req.url === "/slow") {
      setTimeout(() => res.writeHead(200).end("late"), 500);
    } else if (req.url === "/echo") {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () =>
        res
          .writeHead(200)
          .end(`${req.method} ${req.headers["x-token"] ?? "-"} ${body}`),
      );
    } else if (req.url === "/page") {
      res.writeHead(200).end("<html>All systems operational</html>");
    } else {
      res.writeHead(404).end();
    }
  });
  server.on("connection", () => connections++);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("no port");
  base = `http://127.0.0.1:${address.port}`;
});

afterAll(() => {
  server.close();
});

describe("runCheck", () => {
  it("passes on 2xx and records status and latency", async () => {
    const outcome = await runCheck({ url: `${base}/ok` });
    expect(outcome.ok).toBe(true);
    expect(outcome.statusCode).toBe(200);
    expect(outcome.latencyMs).toBeGreaterThanOrEqual(0);
    expect(outcome.error).toBeNull();
  });

  it("fails on non-2xx with an error message", async () => {
    const outcome = await runCheck({ url: `${base}/err` });
    expect(outcome.ok).toBe(false);
    expect(outcome.statusCode).toBe(500);
    expect(outcome.error).toMatch(/500/);
  });

  it("passes when expectStatus matches a non-2xx", async () => {
    const outcome = await runCheck({ url: `${base}/err`, expectStatus: 500 });
    expect(outcome.ok).toBe(true);
    expect(outcome.error).toBeNull();
  });

  it("follows redirects by default", async () => {
    const outcome = await runCheck({ url: `${base}/redirect` });
    expect(outcome.ok).toBe(true);
    expect(outcome.statusCode).toBe(200);
  });

  it("follows a redirect to the same host over the same connection", async () => {
    for (const path of ["/redirect", "/redirect-with-body"]) {
      const before = connections;
      const outcome = await runCheck({ url: `${base}${path}` });
      expect(outcome).toMatchObject({ ok: true, statusCode: 200 });
      expect(connections - before).toBe(1);
    }
  });

  it("follows at once a redirect whose body stalls", async () => {
    const outcome = await runCheck({
      url: `${base}/redirect-stalls`,
      timeoutMs: 3000,
    });
    expect(outcome).toMatchObject({ ok: true, statusCode: 200 });
    expect(outcome.latencyMs).toBeLessThan(1500);
  });

  it("asks for nothing special from caches in front of the site", async () => {
    const outcome = await runCheck({ url: `${base}/headers`, keyword: "- -" });
    expect(outcome).toMatchObject({ ok: true, error: null });
  });

  it("asserts the redirect itself when expectStatus is 3xx", async () => {
    const outcome = await runCheck({
      url: `${base}/redirect`,
      expectStatus: 302,
    });
    expect(outcome.ok).toBe(true);
    expect(outcome.statusCode).toBe(302);
  });

  it("fails with a timeout error when the response is too slow", async () => {
    const outcome = await runCheck({ url: `${base}/slow`, timeoutMs: 100 });
    expect(outcome.ok).toBe(false);
    expect(outcome.statusCode).toBeNull();
    expect(outcome.error).toBe("timeout");
  });

  it("fails with an error on connection refused", async () => {
    const outcome = await runCheck({
      url: "http://127.0.0.1:1/ok",
      timeoutMs: 1000,
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.statusCode).toBeNull();
    expect(outcome.error).toBeTruthy();
  });

  it("sends the method, headers and body", async () => {
    const outcome = await runCheck({
      url: `${base}/echo`,
      method: "POST",
      headers: { "x-token": "abc" },
      body: '{"ping":true}',
      keyword: 'POST abc {"ping":true}',
    });
    expect(outcome.ok).toBe(true);
  });

  it("fails, without throwing, on a header that cannot be sent", async () => {
    const outcome = await runCheck({
      url: `${base}/ok`,
      headers: { authorization: "Bearer ‘abc’" },
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toMatch(/header/);
  });

  it("does not send a body with GET", async () => {
    const outcome = await runCheck({
      url: `${base}/echo`,
      body: "ignored",
      keyword: "GET - ",
    });
    expect(outcome.ok).toBe(true);
  });

  it("fails when a keyword is missing, or present when it must not be", async () => {
    const missing = await runCheck({
      url: `${base}/page`,
      keyword: "degraded",
    });
    expect(missing.ok).toBe(false);
    expect(missing.error).toBe("keyword missing");
    const present = await runCheck({
      url: `${base}/page`,
      keyword: "operational",
      keywordMode: "absent",
    });
    expect(present.ok).toBe(false);
    expect(present.error).toBe("keyword present");
    const fine = await runCheck({
      url: `${base}/page`,
      keyword: "operational",
    });
    expect(fine.ok).toBe(true);
  });
});

describe("header lines", () => {
  it("parses Name: value lines and round-trips through JSON", () => {
    const parsed = parseHeaderLines(
      "Authorization: Bearer x\n\nAccept: text/html",
    );
    expect(parsed).toEqual({
      headers: { Authorization: "Bearer x", Accept: "text/html" },
    });
    if (parsed.error !== undefined) throw new Error("unreachable");
    const json = JSON.stringify(parsed.headers);
    expect(headerLines(json)).toBe(
      "Authorization: Bearer x\nAccept: text/html",
    );
    expect(parseHeaders(json)).toEqual(parsed.headers);
  });

  it("rejects a line without a name", () => {
    expect(parseHeaderLines("no colon here").error).toMatch(/not a header/);
    expect(parseHeaders("not json")).toEqual({});
  });

  it("rejects a value fetch cannot send, and keeps Latin-1", () => {
    expect(parseHeaderLines("Authorization: Bearer ‘abc’").error).toMatch(
      /Authorization header/,
    );
    expect(parseHeaderLines("X-Name: café")).toEqual({
      headers: { "X-Name": "café" },
    });
  });
});

describe("monitorSpec", () => {
  const base = {
    method: "GET",
    headers: null,
    body: null,
    expectStatus: null,
    keyword: null,
    keywordMode: "present" as const,
    port: null,
    dnsType: null,
    dnsExpect: null,
    warnDays: null,
  };

  it("builds a typed spec with the type's defaults filled in", () => {
    expect(
      monitorSpec({ ...base, type: "tcp", url: "db", port: 5432 }),
    ).toEqual({ type: "tcp", url: "db", port: 5432 });
    expect(
      monitorSpec({
        ...base,
        type: "tcp",
        url: "mx.example",
        port: 25,
        keyword: "220",
      }),
    ).toEqual({ type: "tcp", url: "mx.example", port: 25, keyword: "220" });
    for (const port of [25, 587, 2525])
      expect(
        monitorSpec({ ...base, type: "certificate", url: "mx.example", port }),
        String(port),
      ).toMatchObject({ port, starttls: "smtp" });
    for (const port of [465, 993, 8443])
      expect(
        monitorSpec({ ...base, type: "certificate", url: "mx.example", port }),
        String(port),
      ).not.toHaveProperty("starttls");
    expect(monitorSpec({ ...base, type: "dns", url: "example.com" })).toEqual({
      type: "dns",
      url: "example.com",
      dnsType: "A",
      dnsExpect: null,
    });
    expect(
      monitorSpec({ ...base, type: "certificate", url: "example.com" }),
    ).toEqual({
      type: "certificate",
      url: "example.com",
      port: 443,
      warnDays: 14,
    });
    expect(
      monitorSpec({ ...base, type: "domain", url: "example.com" }),
    ).toEqual({ type: "domain", url: "example.com", warnDays: 30 });
    expect(
      monitorSpec({ ...base, type: "http", url: "https://x", method: "POST" }),
    ).toMatchObject({ type: "http", url: "https://x", method: "POST" });
  });

  it("describes what each type points at", () => {
    expect(
      describeTarget({ type: "tcp", url: "db", port: 5432, dnsType: null }),
    ).toBe("db:5432");
    expect(
      describeTarget({ type: "dns", url: "x.com", port: null, dnsType: "MX" }),
    ).toBe("MX x.com");
    expect(
      describeTarget({
        type: "certificate",
        url: "x.com",
        port: 8443,
        dnsType: null,
      }),
    ).toBe("x.com:8443");
    expect(
      describeTarget({ type: "component", url: "", port: null, dnsType: null }),
    ).toBe("set by hand");
  });
});

describe("tcp check", () => {
  it("passes when the port accepts a connection and fails when it does not", async () => {
    const port = Number(new URL(base).port);
    const open = await runCheck({ type: "tcp", url: "127.0.0.1", port });
    expect(open.ok).toBe(true);
    expect(open.latencyMs).toBeGreaterThanOrEqual(0);
    const closed = await runCheck({ type: "tcp", url: "127.0.0.1", port: 1 });
    expect(closed.ok).toBe(false);
    expect(closed.error).toMatch(/ECONNREFUSED|EACCES/);
    const none = await runCheck({ type: "tcp", url: "127.0.0.1", port: null });
    expect(none).toMatchObject({ ok: false, error: "no port" });
  });
});

describe("one lookup per host", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Answers for pinned.test, a name no resolver knows. */
  function resolveTo(address: string) {
    return vi
      .spyOn(dns, "lookup")
      .mockImplementation(async () => [{ address, family: 4 }] as never);
  }

  it("connects to the address the guard resolved, without asking again", async () => {
    const lookup = resolveTo("127.0.0.1");
    const port = new URL(base).port;
    const outcome = await runCheck({ url: `http://pinned.test:${port}/ok` });
    expect(outcome).toMatchObject({ ok: true, statusCode: 200 });
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it("resolves a host once across a redirect to itself", async () => {
    const lookup = resolveTo("127.0.0.1");
    const port = new URL(base).port;
    const outcome = await runCheck({
      url: `http://pinned.test:${port}/redirect`,
    });
    expect(outcome).toMatchObject({ ok: true, statusCode: 200 });
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it("resolves the new host on a redirect to another", async () => {
    const lookup = resolveTo("127.0.0.1");
    const port = new URL(base).port;
    const outcome = await runCheck({
      url: `http://pinned.test:${port}/elsewhere`,
    });
    expect(outcome).toMatchObject({ ok: true, statusCode: 200 });
    expect(lookup.mock.calls.map((call) => call[0])).toEqual([
      "pinned.test",
      "other.test",
    ]);
  });

  it("reports the resolver's reason when the name does not resolve", async () => {
    vi.spyOn(dns, "lookup").mockRejectedValue(
      Object.assign(new Error("getaddrinfo ENOTFOUND pinned.test"), {
        code: "ENOTFOUND",
      }),
    );
    const http = await runCheck({ url: "http://pinned.test/ok" });
    expect(http).toMatchObject({
      ok: false,
      error: "fetch failed (ENOTFOUND)",
    });
    const tcp = await runCheck({ type: "tcp", url: "pinned.test", port: 80 });
    expect(tcp).toMatchObject({ ok: false, error: "ENOTFOUND" });
  });

  it("pins tcp connections too", async () => {
    const lookup = resolveTo("127.0.0.1");
    const port = Number(new URL(base).port);
    const outcome = await runCheck({ type: "tcp", url: "pinned.test", port });
    expect(outcome.ok).toBe(true);
    expect(lookup).toHaveBeenCalledTimes(1);
  });
});

describe("ping check", () => {
  const path = process.env.PATH;
  const dirs: string[] = [];
  afterEach(() => {
    process.env.PATH = path;
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true });
  });

  /** Puts a stand-in `ping` first on the PATH that prints `out` and exits with `code`. */
  function fakePing(out: string, code: number): void {
    const dir = mkdtempSync(join(tmpdir(), "statoss-ping-"));
    dirs.push(dir);
    writeFileSync(
      join(dir, "ping"),
      `#!/bin/sh\nprintf '%s\\n' '${out}' >&2\nexit ${code}\n`,
      { mode: 0o755 },
    );
    process.env.PATH = `${dir}:${path}`;
  }

  it("reads the round trip from ping's output", async () => {
    fakePing("64 bytes from 1.1.1.1: icmp_seq=1 ttl=57 time=12.3 ms", 0);
    const outcome = await runCheck({ type: "ping", url: "1.1.1.1" });
    expect(outcome).toMatchObject({ ok: true, latencyMs: 12, error: null });
  });

  it("calls a silent host no reply", async () => {
    fakePing("1 packets transmitted, 0 received, 100% packet loss", 1);
    const outcome = await runCheck({ type: "ping", url: "1.1.1.1" });
    expect(outcome).toMatchObject({ ok: false, error: "no reply" });
  });

  it("calls a ping this user may not run unavailable, not an outage", async () => {
    fakePing("ping: socket: Operation not permitted", 2);
    const outcome = await runCheck({ type: "ping", url: "1.1.1.1" });
    expect(outcome).toMatchObject({
      ok: false,
      error: "ping unavailable (not permitted)",
    });
  });
});

describe("domain check", () => {
  it("reads the registry's expiry date, and keeps it when it fails too", async () => {
    const expiration = "2027-03-01T00:00:00Z";
    const answer = (date: string) =>
      new Response(
        JSON.stringify({
          events: [{ eventAction: "expiration", eventDate: date }],
        }),
        { status: 200, headers: { "content-type": "application/rdap+json" } },
      );
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => answer(expiration)),
    );
    try {
      expect(
        await runCheck({ type: "domain", url: "example.com" }),
      ).toMatchObject({ ok: true, expiresAt: Date.parse(expiration) });
      const soon = new Date(Date.now() + 3 * 24 * 3600_000).toISOString();
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => answer(soon)),
      );
      expect(
        await runCheck({ type: "domain", url: "example.com", warnDays: 30 }),
      ).toMatchObject({ ok: false, expiresAt: Date.parse(soon) });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("tells a domain nobody has from an ending without an RDAP server", async () => {
    const notFound = (url: string) =>
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => {
          const res = new Response(null, { status: 404 });
          Object.defineProperty(res, "url", { value: url });
          return res;
        }),
      );
    try {
      notFound("https://rdap.verisign.com/com/v1/domain/example.com");
      expect(
        await runCheck({ type: "domain", url: "example.com" }),
      ).toMatchObject({ ok: false, error: "domain not registered" });
      notFound("https://rdap.org/domain/example.de");
      expect(
        await runCheck({ type: "domain", url: "example.de" }),
      ).toMatchObject({ ok: true, error: null });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

/** A TCP server on loopback that runs `talk` on each connection. */
async function tcpServer(talk: (socket: Socket) => void) {
  const srv = createTcpServer(talk);
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const { port } = srv.address() as { port: number };
  return {
    port,
    close: () => new Promise<void>((resolve) => srv.close(() => resolve())),
  };
}

describe("tcp check with greeting text", () => {
  it("passes when the greeting has the text, and says what came when it does not", async () => {
    const smtp = await tcpServer((s) => {
      s.on("error", () => {});
      s.write("220 mx.example ESMTP ready\r\n");
    });
    const silent = await tcpServer((s) => s.on("error", () => {}));
    const closes = await tcpServer((s) => s.end("-ERR go away\r\n"));
    try {
      const spec = (port: number, keyword: string) => ({
        type: "tcp" as const,
        url: "127.0.0.1",
        port,
        keyword,
        timeoutMs: 500,
      });
      expect(await runCheck(spec(smtp.port, "220"))).toMatchObject({
        ok: true,
        error: null,
      });
      expect(await runCheck(spec(smtp.port, "SSH-2.0"))).toMatchObject({
        ok: false,
        error: 'greeting lacks "SSH-2.0": 220 mx.example ESMTP ready',
      });
      expect(await runCheck(spec(silent.port, "220"))).toMatchObject({
        ok: false,
        error: "timeout",
      });
      expect(await runCheck(spec(closes.port, "220"))).toMatchObject({
        ok: false,
        error: 'greeting lacks "220": -ERR go away',
      });
      // Without text, a silent server passes: connecting is enough.
      expect(
        await runCheck({ type: "tcp", url: "127.0.0.1", port: silent.port }),
      ).toMatchObject({ ok: true });
    } finally {
      await Promise.all([smtp.close(), silent.close(), closes.close()]);
    }
  });
});

describe("certificate check over SMTP's STARTTLS", () => {
  /** A mail server that greets, answers EHLO with `ehlo` and STARTTLS with `starttls`. */
  const mailServer = (ehlo: string[], starttls: string, said: string[]) =>
    tcpServer((s) => {
      s.on("error", () => {});
      s.write("220 mx.example ESMTP\r\n");
      let buf = "";
      s.on("data", (chunk) => {
        buf += chunk.toString();
        for (let i = buf.indexOf("\r\n"); i >= 0; i = buf.indexOf("\r\n")) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 2);
          said.push(line);
          if (line.startsWith("EHLO")) s.write(ehlo.join("\r\n") + "\r\n");
          // Then a TLS server would take over; this one hangs up.
          else if (line === "STARTTLS") s.end(starttls + "\r\n");
        }
      });
    });

  it("greets, says EHLO, asks for STARTTLS, then starts the handshake", async () => {
    const said: string[] = [];
    const mx = await mailServer(
      ["250-mx.example", "250-PIPELINING", "250-STARTTLS", "250 8BITMIME"],
      "220 2.0.0 Ready to start TLS",
      said,
    );
    try {
      const outcome = await runCheck({
        type: "certificate",
        url: "127.0.0.1",
        port: mx.port,
        starttls: "smtp",
        timeoutMs: 1_000,
      });
      expect(said).toEqual([
        expect.stringMatching(/^EHLO [\w.-]+$/),
        "STARTTLS",
      ]);
      // The server hung up instead of a handshake: a TLS failure, not SMTP's.
      expect(outcome.ok).toBe(false);
      expect(outcome.error).not.toMatch(/SMTP|STARTTLS/);
    } finally {
      await mx.close();
    }
  });

  it("fails when STARTTLS is not offered or refused, and on a server that is not SMTP", async () => {
    const said: string[] = [];
    const plain = await mailServer(
      ["250-mx.example", "250 8BITMIME"],
      "",
      said,
    );
    const refusing = await mailServer(
      ["250-mx.example", "250 STARTTLS"],
      "454 4.7.0 TLS not available",
      said,
    );
    const notSmtp = await tcpServer((s) => {
      s.on("error", () => {});
      s.write("SSH-2.0-OpenSSH_9.9\r\n");
    });
    try {
      const check = (port: number) =>
        runCheck({
          type: "certificate",
          url: "127.0.0.1",
          port,
          starttls: "smtp",
          timeoutMs: 1_000,
        });
      expect(await check(plain.port)).toMatchObject({
        ok: false,
        error: "STARTTLS not offered",
      });
      expect(await check(refusing.port)).toMatchObject({
        ok: false,
        error: "STARTTLS refused: 454 4.7.0 TLS not available",
      });
      expect(await check(notSmtp.port)).toMatchObject({
        ok: false,
        error: "not SMTP: SSH-2.0-OpenSSH_9.9",
      });
    } finally {
      await Promise.all([plain.close(), refusing.close(), notSmtp.close()]);
    }
  });
});

describe("what a server says, as an error shows it", () => {
  it("reads a mail server that ends lines with a bare LF, and shows binary greetings as printable text", async () => {
    const said: string[] = [];
    const lf = await tcpServer((s) => {
      s.on("error", () => {});
      s.write("220 mx.example\n");
      s.on("data", (chunk) => {
        const line = chunk.toString().trim();
        said.push(line);
        if (line.startsWith("EHLO")) s.write("250-mx.example\n250 STARTTLS\n");
        else if (line === "STARTTLS") s.end("220 go ahead\n");
      });
    });
    const binary = await tcpServer((s) => {
      s.on("error", () => {});
      s.write(Buffer.from([0x16, 0x03, 0x01, 0x41, 0x42]));
      s.end();
    });
    try {
      const outcome = await runCheck({
        type: "certificate",
        url: "127.0.0.1",
        port: lf.port,
        starttls: "smtp",
        timeoutMs: 1_000,
      });
      expect(said).toEqual([
        expect.stringMatching(/^EHLO [\w.-]+$/),
        "STARTTLS",
      ]);
      expect(outcome.error).not.toMatch(/SMTP|STARTTLS|timeout/);
      expect(
        await runCheck({
          type: "tcp",
          url: "127.0.0.1",
          port: binary.port,
          keyword: "220",
          timeoutMs: 1_000,
        }),
      ).toMatchObject({ ok: false, error: 'greeting lacks "220": ???AB' });
    } finally {
      await Promise.all([lf.close(), binary.close()]);
    }
  });
});
