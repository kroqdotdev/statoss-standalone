import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { forgetSecretsKeys, isSealed, seal, unseal } from "./secrets";

const key = () => randomBytes(32).toString("base64");

afterEach(() => {
  vi.unstubAllEnvs();
  forgetSecretsKeys();
});

describe("sealed secrets", () => {
  it("seals with a fresh IV each time and opens again", () => {
    vi.stubEnv("SECRETS_KEY", key());
    const a = seal("Authorization: Bearer x");
    const b = seal("Authorization: Bearer x");
    expect(isSealed(a)).toBe(true);
    expect(a).not.toBe(b);
    expect(a).not.toContain("Bearer");
    expect(unseal(a)).toBe("Authorization: Bearer x");
    expect(unseal(b)).toBe("Authorization: Bearer x");
  });

  it("seals a value that only looks sealed, and reads a plain one as it is", () => {
    const typed = seal("x").replace(/:[^:]+$/, ":AAAA");
    expect(unseal(seal(typed))).toBe(typed);
    expect(unseal("https://hooks.slack.com/a")).toBe(
      "https://hooks.slack.com/a",
    );
  });

  it("opens with an old key after a rotation, and seals with the new one", () => {
    const first = key();
    vi.stubEnv("SECRETS_KEY", first);
    const before = seal("s");
    forgetSecretsKeys();
    vi.stubEnv("SECRETS_KEY", key());
    expect(() => unseal(before)).toThrow(/unknown key/);
    forgetSecretsKeys();
    vi.stubEnv("SECRETS_KEY_OLD", first);
    expect(unseal(before)).toBe("s");
    expect(seal("s").split(":")[2]).not.toBe(before.split(":")[2]);
  });

  it("refuses a value changed after sealing", () => {
    const sealed = seal("secret");
    const packed = Buffer.from(sealed.split(":")[3], "base64");
    packed[packed.length - 1] ^= 1;
    const [prefix, version, id] = sealed.split(":");
    expect(() =>
      unseal(`${prefix}:${version}:${id}:${packed.toString("base64")}`),
    ).toThrow();
  });

  it("needs a key of 32 bytes", () => {
    vi.stubEnv("SECRETS_KEY", Buffer.alloc(16).toString("base64"));
    expect(() => seal("x")).toThrow(/32 bytes/);
  });
});
