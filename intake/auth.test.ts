import { describe, expect, it } from "vitest";
import { keyFromAuthHeader, keyFromDsn, logKey, requestKey } from "./auth.ts";
import { Budget } from "./decompress.ts";

const KEY = "0123456789abcdef0123456789abcdef";
const basic = (s: string) => `Basic ${Buffer.from(s).toString("base64")}`;

describe("logKey", () => {
  it("reads Bearer, X-Statoss-Key and HTTP Basic's password, in lower case", () => {
    expect(logKey({ authorization: `Bearer ${KEY.toUpperCase()}` })).toBe(KEY);
    expect(logKey({ authorization: `bearer   ${KEY}` })).toBe(KEY);
    expect(logKey({ "x-statoss-key": ` ${KEY} ` })).toBe(KEY);
    expect(logKey({ authorization: basic(`statoss:${KEY}`) })).toBe(KEY);
    // Heroku's drain URL with the key as the user and no password.
    expect(logKey({ authorization: basic(`${KEY}:`) })).toBe(KEY);
    expect(logKey({ authorization: basic(KEY) })).toBe(KEY);
  });

  it("prefers X-Statoss-Key, and finds nothing in Sentry's header or an empty one", () => {
    expect(
      logKey({ "x-statoss-key": KEY, authorization: "Bearer other" }),
    ).toBe(KEY);
    expect(logKey({ authorization: `Sentry sentry_key=${KEY}` })).toBeNull();
    expect(logKey({ authorization: basic(":") })).toBeNull();
    expect(logKey({ authorization: "Bearer" })).toBeNull();
    expect(logKey({})).toBeNull();
  });
});

describe("Sentry's ways", () => {
  it("still read the key as before", () => {
    expect(
      keyFromAuthHeader(`Sentry sentry_key=${KEY}, sentry_version=7`),
    ).toBe(KEY);
    expect(requestKey({}, new URLSearchParams(`sentry_key=${KEY}`))).toBe(KEY);
    expect(keyFromDsn(`https://${KEY}@status.example.com/7`)).toBe(KEY);
  });
});

describe("Budget with a parent", () => {
  it("takes from both and gives back to both", () => {
    const all = new Budget(100);
    const logs = new Budget(60, all);
    expect(logs.take(50)).toBe(true);
    expect(all.used).toBe(50);
    expect(logs.take(20)).toBe(false);
    expect(all.take(50)).toBe(true);
    // The parent is full: the share cannot take what it has room for.
    logs.give(50);
    expect(all.used).toBe(50);
    expect(logs.take(10)).toBe(true);
    expect(all.take(41)).toBe(false);
    logs.give(1000);
    expect(logs.used).toBe(0);
    expect(all.used).toBe(50);
  });
});
