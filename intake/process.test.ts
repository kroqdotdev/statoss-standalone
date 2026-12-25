import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The service as production runs it: `node server.ts`, with Node's own
 * type stripping, which takes erasable TypeScript only. A ClickHouse that
 * refuses connections stands in, so nothing leaves the machine.
 */
describe("node server.ts", () => {
  it("starts, answers health, and stops cleanly on SIGTERM", async () => {
    const child = spawn(process.execPath, ["server.ts"], {
      cwd: fileURLToPath(new URL(".", import.meta.url)),
      env: {
        NODE_ENV: "production",
        PATH: process.env.PATH,
        PORT: "0",
        CLICKHOUSE_URL: "http://127.0.0.1:9",
        CLICKHOUSE_PASSWORD: "x",
        NODE_NO_WARNINGS: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.stderr.on("data", (d: Buffer) => (out += d.toString()));
    const exited = new Promise<number | null>((r) => child.on("exit", r));

    const port = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`no start: ${out}`)),
        10_000,
      );
      const look = () => {
        const m = /intake listening on (\d+)/.exec(out);
        if (m) {
          clearTimeout(timer);
          resolve(m[1]);
        } else setTimeout(look, 25);
      };
      look();
    });
    // No ClickHouse, so no keys: alive, but not ready.
    const health = await fetch(`http://127.0.0.1:${port}/health`);
    expect(health.status).toBe(503);
    const ingest = await fetch(`http://127.0.0.1:${port}/api/7/envelope/`, {
      method: "POST",
      body: "{}\n",
    });
    expect(ingest.status).toBe(503);

    child.kill("SIGTERM");
    expect(await exited).toBe(0);
    expect(out).toMatch(/keys: clickhouse unreachable/);
    expect(out).toMatch(/SIGTERM: stopping/);
    expect(out).toMatch(/stopped, every row written/);
  }, 20_000);
});
