import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import { createServer as createTcpServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer as createTlsServer } from "node:tls";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  interleave,
  raceConnect,
  type Address,
} from "../../prober/connect.mjs";
import { runCheck } from "./checker";

// The servers here listen on loopback, which the guard refuses otherwise.
process.env.ALLOW_PRIVATE_TARGETS = "1";

/**
 * A stand-in for one connection attempt: it connects after `connectMs`,
 * fails with `code` after `failMs`, or never answers.
 */
function attempt(plan: { connectMs?: number; failMs?: number; code?: string }) {
  const socket = new EventEmitter() as unknown as Socket & {
    destroyed: boolean;
  };
  socket.destroyed = false;
  const timer =
    plan.connectMs !== undefined
      ? setTimeout(() => socket.emit("connect"), plan.connectMs)
      : plan.failMs !== undefined
        ? setTimeout(
            () =>
              socket.emit(
                "error",
                Object.assign(new Error(plan.code ?? "ECONNREFUSED"), {
                  code: plan.code ?? "ECONNREFUSED",
                }),
              ),
            plan.failMs,
          )
        : null;
  (socket as unknown as { destroy: () => void }).destroy = () => {
    socket.destroyed = true;
    if (timer) clearTimeout(timer);
  };
  return socket;
}

const V6A: Address = { address: "2001:db8::1", family: 6 };
const V6B: Address = { address: "2001:db8::2", family: 6 };
const V4A: Address = { address: "192.0.2.1", family: 4 };
const V4B: Address = { address: "192.0.2.2", family: 4 };

/** Races `addresses` against planned attempts, keyed by address. */
function race(
  addresses: Address[],
  plans: Record<string, Parameters<typeof attempt>[0]>,
  timeoutMs = 2000,
) {
  const dialled: string[] = [];
  const sockets = new Map<string, ReturnType<typeof attempt>>();
  const result = raceConnect(addresses, 443, {
    timeoutMs,
    dial: (target) => {
      dialled.push(target.address);
      const socket = attempt(plans[target.address] ?? {});
      sockets.set(target.address, socket);
      return socket;
    },
  });
  return { result, dialled, sockets };
}

describe("racing a site's addresses", () => {
  it("takes the families in turns, starting with the first", () => {
    expect(interleave([V6A, V6B, V4A, V4B]).map((a) => a.address)).toEqual([
      V6A.address,
      V4A.address,
      V6B.address,
      V4B.address,
    ]);
    expect(interleave([V4A, V6A, V6B]).map((a) => a.address)).toEqual([
      V4A.address,
      V6A.address,
      V6B.address,
    ]);
  });

  it("connects a far site on its first address, where dropping it after a quarter second would not", async () => {
    // A 300 ms round trip on every address: Node's own fallback read
    // (n - 1) x 250 ms more; the race keeps the first attempt going.
    const { result, dialled } = race([V6A, V4A, V6B, V4B], {
      [V6A.address]: { connectMs: 300 },
      [V4A.address]: { connectMs: 300 },
      [V6B.address]: { connectMs: 300 },
      [V4B.address]: { connectMs: 300 },
    });
    const won = await result;
    expect(won.address).toBe(V6A.address);
    expect(won.connectMs).toBeGreaterThanOrEqual(290);
    expect(won.connectMs).toBeLessThan(400);
    expect(dialled).toEqual([V6A.address, V4A.address]);
  });

  it("starts the next address after a quarter second when the first is silent", async () => {
    const { result, sockets } = race([V6A, V4A], {
      [V4A.address]: { connectMs: 20 },
    });
    const won = await result;
    expect(won.address).toBe(V4A.address);
    expect(won.connectMs).toBeGreaterThanOrEqual(260);
    expect(won.connectMs).toBeLessThan(400);
    // The silent attempt is closed once the other wins.
    expect(sockets.get(V6A.address)?.destroyed).toBe(true);
  });

  it("moves on at once from an address that fails, as IPv6 does on a box without it", async () => {
    const { result } = race([V6A, V4A], {
      [V6A.address]: { failMs: 1, code: "ENETUNREACH" },
      [V4A.address]: { connectMs: 20 },
    });
    const won = await result;
    expect(won.address).toBe(V4A.address);
    expect(won.connectMs).toBeLessThan(150);
  });

  it("reports the last failure when every address fails, and times out on silence", async () => {
    const failing = race([V6A, V4A], {
      [V6A.address]: { failMs: 5, code: "ENETUNREACH" },
      [V4A.address]: { failMs: 10, code: "ECONNREFUSED" },
    });
    await expect(failing.result).rejects.toMatchObject({
      code: "ECONNREFUSED",
    });
    const silent = race([V4A], {}, 300);
    await expect(silent.result).rejects.toMatchObject({ code: "ETIMEDOUT" });
    expect(silent.sockets.get(V4A.address)?.destroyed).toBe(true);
  });
});

describe("where a check's time goes", () => {
  let server: Server;
  let port = 0;
  let lastUserAgent: string | undefined;

  beforeAll(async () => {
    server = createHttpServer((req, res) => {
      lastUserAgent = req.headers["user-agent"];
      if (req.url === "/slow") setTimeout(() => res.end("late"), 300);
      else res.end("ok");
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const address = server.address();
    if (address === null || typeof address === "string")
      throw new Error("no port");
    port = address.port;
  });

  afterAll(() => {
    server.close();
  });

  it("splits an HTTP reading into lookup, connection and the wait for the headers", async () => {
    const outcome = await runCheck({ url: `http://127.0.0.1:${port}/slow` });
    expect(outcome).toMatchObject({ ok: true, address: "127.0.0.1" });
    const timing = outcome.timing;
    expect(timing?.tlsMs).toBeNull();
    expect(timing?.dnsMs).toBeGreaterThanOrEqual(0);
    expect(timing?.connectMs).toBeGreaterThanOrEqual(0);
    expect(timing?.firstByteMs).toBeGreaterThanOrEqual(290);
    expect(
      (timing?.dnsMs ?? 0) +
        (timing?.connectMs ?? 0) +
        (timing?.firstByteMs ?? 0),
    ).toBe(outcome.latencyMs);
  });

  it("reaches a server on IPv6 loopback", async () => {
    const v6 = createHttpServer((_req, res) => res.end("ok"));
    const listening = await new Promise<boolean>((resolve) => {
      v6.once("error", () => resolve(false));
      v6.listen(0, "::1", () => resolve(true));
    });
    if (!listening) return; // No IPv6 loopback on this machine.
    try {
      const address = v6.address();
      if (address === null || typeof address === "string") return;
      const outcome = await runCheck({ url: `http://[::1]:${address.port}/` });
      expect(outcome).toMatchObject({ ok: true, address: "::1" });
    } finally {
      v6.close();
    }
  });

  it("names itself, unless the monitor sets its own User-Agent", async () => {
    await runCheck({ url: `http://127.0.0.1:${port}/` });
    expect(lastUserAgent).toBe(
      "StatOSS/1.0 (+https://github.com/kroqdotdev/statoss-standalone)",
    );
    await runCheck({
      url: `http://127.0.0.1:${port}/`,
      headers: { "User-Agent": "Mine/2" },
    });
    expect(lastUserAgent).toBe("Mine/2");
  });

  it("times a TCP connection and leaves no phase it does not have", async () => {
    const outcome = await runCheck({ type: "tcp", url: "127.0.0.1", port });
    expect(outcome).toMatchObject({ ok: true, address: "127.0.0.1" });
    expect(outcome.timing).toMatchObject({ tlsMs: null, firstByteMs: null });
    expect(outcome.timing?.connectMs).toBeGreaterThanOrEqual(0);
    const refused = await runCheck({ type: "tcp", url: "127.0.0.1", port: 1 });
    expect(refused.error).toMatch(/ECONNREFUSED|EACCES/);
    expect(refused.timing?.connectMs).toBeNull();
  });

  it("gives no phases for a check without its own connection", async () => {
    const dns = await runCheck({ type: "dns", url: "localhost" });
    expect(dns).toMatchObject({ timing: null, address: null });
  });

  it("times the TLS handshake of a certificate check", async (context) => {
    let dir: string;
    try {
      dir = mkdtempSync(join(tmpdir(), "statoss-cert-"));
      execFileSync(
        "openssl",
        [
          "req",
          "-x509",
          "-newkey",
          "ec",
          "-pkeyopt",
          "ec_paramgen_curve:prime256v1",
          "-days",
          "2",
          "-nodes",
          "-subj",
          "/CN=localhost",
          "-keyout",
          join(dir, "key.pem"),
          "-out",
          join(dir, "cert.pem"),
        ],
        { stdio: "ignore" },
      );
    } catch {
      context.skip(); // No openssl to make a certificate with.
      return;
    }
    const tls = createTlsServer(
      {
        key: readFileSync(join(dir, "key.pem")),
        cert: readFileSync(join(dir, "cert.pem")),
      },
      (socket) => socket.end(),
    );
    try {
      await new Promise<void>((resolve) => tls.listen(0, "127.0.0.1", resolve));
      const address = tls.address();
      if (address === null || typeof address === "string") return;
      const outcome = await runCheck({
        type: "certificate",
        url: "127.0.0.1",
        port: address.port,
      });
      // Self-signed, so not trusted; the handshake still happened.
      expect(outcome.ok).toBe(false);
      expect(outcome.error).toMatch(/certificate invalid/);
      expect(outcome.address).toBe("127.0.0.1");
      expect(outcome.timing?.tlsMs).toBeGreaterThanOrEqual(0);
      expect(outcome.timing?.connectMs).toBeGreaterThanOrEqual(0);
    } finally {
      tls.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("counts a server slow to take up an accepted connection as waiting for the first byte", async () => {
    // The system accepts the connection at once; the server reads it only
    // later, so the wait shows as time to the first byte, not connecting.
    const slow = createTcpServer({ pauseOnConnect: true }, (socket) => {
      setTimeout(() => {
        socket.resume();
        socket.end("HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok");
      }, 150);
    });
    await new Promise<void>((resolve) => slow.listen(0, "127.0.0.1", resolve));
    try {
      const address = slow.address();
      if (address === null || typeof address === "string") return;
      const outcome = await runCheck({
        url: `http://127.0.0.1:${address.port}/`,
      });
      expect(outcome.ok).toBe(true);
      expect(outcome.latencyMs).toBeGreaterThanOrEqual(140);
      expect(outcome.timing?.firstByteMs).toBeGreaterThanOrEqual(140);
      expect(outcome.timing?.connectMs).toBeLessThan(100);
    } finally {
      slow.close();
    }
  });
});
