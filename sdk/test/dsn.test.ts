import { afterEach, describe, expect, it, vi } from "vitest";
import {
  authHeader,
  dsnToString,
  envelopeEndpoint,
  envelopeUrlWithQueryAuth,
  parseDsn,
} from "../src/dsn.js";
import { captureMessage, flush, init } from "../src/index.js";
import { KEY, reset } from "./helpers.js";

describe("parseDsn", () => {
  it("reads a StatOSS DSN", () => {
    const { dsn } = parseDsn(`https://${KEY}@ingest.example.com/42`);
    expect(dsn).toEqual({
      protocol: "https",
      publicKey: KEY,
      host: "ingest.example.com",
      port: "",
      path: "",
      projectId: "42",
    });
    expect(envelopeEndpoint(dsn!)).toBe(
      "https://ingest.example.com/api/42/envelope/",
    );
    expect(dsnToString(dsn!)).toBe(`https://${KEY}@ingest.example.com/42`);
  });

  it("reads a self-hosted Sentry DSN with a port, a path and a secret", () => {
    const { dsn } = parseDsn("http://abc:secret@localhost:9000/sentry/7/");
    expect(dsn).toMatchObject({
      protocol: "http",
      publicKey: "abc",
      host: "localhost",
      port: "9000",
      path: "sentry",
      projectId: "7",
    });
    expect(envelopeEndpoint(dsn!)).toBe(
      "http://localhost:9000/sentry/api/7/envelope/",
    );
    // The secret is never repeated.
    expect(dsnToString(dsn!)).toBe("http://abc@localhost:9000/sentry/7");
  });

  it("builds the query and header forms of the key", () => {
    const { dsn } = parseDsn(`https://${KEY}@ingest.example.com/42`);
    expect(envelopeUrlWithQueryAuth(dsn!)).toBe(
      `https://ingest.example.com/api/42/envelope/?sentry_version=7&sentry_key=${KEY}&sentry_client=statoss.javascript%2F0.5.0`,
    );
    expect(authHeader(dsn!)).toBe(
      `Sentry sentry_version=7, sentry_key=${KEY}, sentry_client=statoss.javascript/0.5.0`,
    );
  });

  it.each([
    [undefined, "The DSN is empty."],
    ["", "The DSN is empty."],
    [42, "The DSN is empty."],
    [
      `ftp://${KEY}@ingest.example.com/42`,
      "The DSN must start with https:// (or http://).",
    ],
    ["https://ingest.example.com/42", "The DSN should look like"],
    [
      `https://${KEY}@ingest.example.com`,
      "The DSN has no app number after the host.",
    ],
    [
      `https://${KEY}@ingest.example.com/`,
      "The DSN has no app number after the host.",
    ],
    [
      `https://${KEY}@ingest.example.com/my-app`,
      `The DSN's app number must be digits, not "my-app".`,
    ],
    [`https://${KEY}@ingest.example.com/42?x=1`, "The DSN should look like"],
    [`https://${KEY}@ingest example.com/42`, "The DSN should look like"],
  ])("rejects %s with a reason", (input, reason) => {
    const result = parseDsn(input);
    expect(result.dsn).toBeUndefined();
    expect(result.error).toContain(reason);
  });
});

describe("init with a bad DSN", () => {
  afterEach(reset);

  it("does not throw, sends nothing, and explains itself only in debug mode", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const transport = vi.fn();
    init({ dsn: "not a dsn", transport });
    expect(warn).not.toHaveBeenCalled();
    init({ dsn: "not a dsn", transport, debug: true });
    expect(warn).toHaveBeenCalledWith(
      "[StatOSS]",
      "Not started: The DSN must start with https:// (or http://).",
    );
    expect(captureMessage("hello")).toMatch(/^[0-9a-f]{32}$/);
    await flush(10);
    expect(transport).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});
