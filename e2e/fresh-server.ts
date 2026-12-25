import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { E2E_DIR } from "./journeys";

/** Where the journeys of a fresh server reach it. */
export const FRESH = `http://localhost:${process.env.FRESH_PORT ?? 3224}`;

export interface FreshServer {
  /** Its folder: the database and secrets.json, made at its first start. */
  dir: string;
  stop: () => Promise<void>;
}

/**
 * Every variable the app reads, empty, which counts as unset. Set like
 * this, one in a .env of whoever runs the journeys stays out of them.
 */
function nothingSet(): Record<string, string> {
  const names = readFileSync(".env.example", "utf8").matchAll(
    /^(?:# )?([A-Z][A-Z0-9_]+)=/gm,
  );
  return Object.fromEntries([...names].map(([, name]) => [name, ""]));
}

/**
 * Starts the built app the way a new installation starts: an empty folder
 * for its data and, but for the check interval, nothing else set. Its
 * scheduler runs, so its checks are real ones.
 */
export async function startFresh(name: string): Promise<FreshServer> {
  const dir = resolve(E2E_DIR, `fresh-${name}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  let said = "";
  const child = spawn(
    process.execPath,
    ["node_modules/next/dist/bin/next", "start", "-p", new URL(FRESH).port],
    {
      env: {
        ...process.env,
        ...nothingSet(),
        DB_PATH: `${dir}/statoss.db`,
        CONFIG_PATH: `${dir}/config.yaml`,
        // More often than each minute, so a journey does not wait for one.
        CHECK_INTERVAL_SECONDS: "10",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (chunk) => (said += String(chunk)));
  const gone = new Promise<void>((done) => child.once("exit", () => done()));
  const stop = async () => {
    child.kill("SIGTERM");
    const hard = setTimeout(() => child.kill("SIGKILL"), 10_000);
    await gone;
    clearTimeout(hard);
  };
  for (let i = 0; i < 120 && child.exitCode === null; i++) {
    const up = await fetch(`${FRESH}/api/live`).then(
      (res) => res.ok,
      () => false,
    );
    if (up) return { dir, stop };
    await new Promise((r) => setTimeout(r, 250));
  }
  await stop();
  throw new Error(`the fresh server did not start:\n${said}`);
}
