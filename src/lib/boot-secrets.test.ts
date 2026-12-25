import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bootSecret, makeBootSecrets, secretsPath } from "./boot-secrets";

const globals = globalThis as { __statossSecrets?: unknown };
let dir: string;

/** A server just started: nothing read yet. */
const restart = () => (globals.__statossSecrets = undefined);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "statoss-secrets-"));
  // Test runs write nothing; here a server outside of one is played.
  vi.stubEnv("VITEST", undefined);
  vi.stubEnv("DB_PATH", join(dir, "data", "statoss.db"));
  for (const name of ["BETTER_AUTH_SECRET", "SECRETS_KEY", "PROBER_SECRET"])
    vi.stubEnv(name, undefined);
  vi.spyOn(console, "log").mockImplementation(() => {});
  restart();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  restart();
  rmSync(dir, { recursive: true });
});

describe("the server's own secrets", () => {
  it("are made once, kept next to the database and read by nobody else", () => {
    const auth = bootSecret("BETTER_AUTH_SECRET");
    const key = bootSecret("SECRETS_KEY");
    expect(auth).toMatch(/^[0-9a-f]{64}$/);
    expect(Buffer.from(key, "base64")).toHaveLength(32);
    expect(secretsPath()).toBe(join(dir, "data", "secrets.json"));
    expect(statSync(secretsPath()).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(secretsPath(), "utf8"))).toEqual({
      BETTER_AUTH_SECRET: auth,
      SECRETS_KEY: key,
    });
    restart();
    expect(bootSecret("BETTER_AUTH_SECRET")).toBe(auth);
    expect(bootSecret("SECRETS_KEY")).toBe(key);
    // The secret itself is not in the log.
    expect(JSON.stringify(vi.mocked(console.log).mock.calls)).not.toContain(
      auth,
    );
  });

  it("are all in the file after the start, whether used yet or not", () => {
    makeBootSecrets();
    expect(
      Object.keys(JSON.parse(readFileSync(secretsPath(), "utf8"))),
    ).toEqual(["BETTER_AUTH_SECRET", "SECRETS_KEY", "PROBER_SECRET"]);
  });

  it("come from the environment when it has them, and are not written down", () => {
    vi.stubEnv("PROBER_SECRET", "from-the-environment");
    expect(bootSecret("PROBER_SECRET")).toBe("from-the-environment");
    expect(existsSync(secretsPath())).toBe(false);
  });

  it("keep what another worker wrote meanwhile", () => {
    bootSecret("BETTER_AUTH_SECRET");
    const held = JSON.parse(readFileSync(secretsPath(), "utf8"));
    writeFileSync(
      secretsPath(),
      JSON.stringify({ ...held, PROBER_SECRET: "the-other-worker's" }),
    );
    expect(bootSecret("PROBER_SECRET")).toBe("the-other-worker's");
  });

  it("stop the server rather than replace a damaged file", () => {
    bootSecret("SECRETS_KEY");
    writeFileSync(secretsPath(), '{"SECRETS_KEY": "ab');
    restart();
    expect(() => bootSecret("SECRETS_KEY")).toThrow();
    expect(readFileSync(secretsPath(), "utf8")).toBe('{"SECRETS_KEY": "ab');
  });

  it("are not made by a read-only copy", () => {
    vi.stubEnv("READ_ONLY", "1");
    expect(() => bootSecret("SECRETS_KEY")).toThrow(/read-only/);
    expect(existsSync(secretsPath())).toBe(false);
  });

  it("write nothing during a build", () => {
    vi.stubEnv("NEXT_PHASE", "phase-production-build");
    for (const name of [
      "BETTER_AUTH_SECRET",
      "SECRETS_KEY",
      "PROBER_SECRET",
    ] as const)
      expect(bootSecret(name)).not.toBe("");
    expect(existsSync(secretsPath())).toBe(false);
  });
});
