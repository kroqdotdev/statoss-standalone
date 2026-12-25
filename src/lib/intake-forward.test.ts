import { describe, expect, it } from "vitest";
import { intakeTarget } from "./intake-forward";

const BASE = "http://intake:8080";

describe("intakeTarget", () => {
  it("passes on what SDKs and log senders post", () => {
    expect(intakeTarget("/api/42/envelope/", "?sentry_key=a", BASE)?.href).toBe(
      "http://intake:8080/api/42/envelope?sentry_key=a",
    );
    for (const path of ["/api/7/store", "/v1/logs", "/logs", "/logs/heroku"])
      expect(intakeTarget(path, "", BASE)?.pathname).toBe(path);
  });

  it("leaves every other path to the app, sentry-cli's included", () => {
    for (const path of [
      "/api/0/organizations/x/releases/",
      "/api/v1/pages",
      "/api/42/envelope/x",
      "/app/logs",
      "/logs/other",
    ])
      expect(intakeTarget(path, "", BASE)).toBeNull();
  });

  it("does nothing without an intake", () => {
    expect(intakeTarget("/api/42/envelope/", "", undefined)).toBeNull();
    expect(intakeTarget("/api/42/envelope/", "", "")).toBeNull();
  });
});
