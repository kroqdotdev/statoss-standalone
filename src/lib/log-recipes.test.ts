import { describe, expect, it } from "vitest";
import { logRecipes, placeholderValues } from "./log-recipes";

const KEY = "0123456789abcdef0123456789abcdef";
const DSN = `https://${KEY}@ingest.example.net/42`;
const filled = logRecipes({ key: KEY, dsn: DSN, host: "ingest.example.net" });
const code = (id: string) =>
  filled
    .find((r) => r.id === id)!
    .blocks.map((b) => b.code)
    .join("\n");

describe("the ways logs come in", () => {
  it("fills the app's key in everywhere, leaving no placeholder for it", () => {
    for (const recipe of filled) {
      const text = recipe.blocks.map((b) => b.code).join("\n");
      expect(text, recipe.id).not.toContain("<key>");
      expect(text, recipe.id).not.toContain("<app number>");
      if (!["statoss-sdk", "statoss-python"].includes(recipe.id))
        expect(text, recipe.id).toMatch(new RegExp(`${KEY}|${DSN}`));
    }
  });

  it("sends each to the path intake reads it on", () => {
    expect(code("statoss-sdk")).toContain(`dsn: "${DSN}", logs: true`);
    expect(code("statoss-python")).toContain(`dsn="${DSN}", enable_logs=True`);
    expect(code("statoss-rust")).toContain(`.dsn("${DSN}").logs(true)`);
    // The snippet uses tracing and tracing-subscriber, so they are added too.
    expect(code("statoss-rust")).toContain(
      "cargo add tracing tracing-subscriber",
    );
    expect(code("sentry-javascript")).toContain(`dsn: "${DSN}"`);
    expect(code("sentry-python")).toContain(`dsn="${DSN}"`);
    // As Sentry's logs page writes it.
    expect(code("sentry-python")).toMatch(
      /^import sentry_sdk\n\n[^]*\nsentry_sdk\.logger\.info\(/,
    );
    expect(code("sentry-python")).not.toContain("import logger");
    expect(code("sentry-javascript")).toMatch(
      /^import \* as Sentry from "@sentry\/node";[^]*\nSentry\.logger\.info\(/,
    );
    expect(code("fly")).toMatch(
      /# Delete \[http_service\] from fly.toml, then:\nfly deploy --no-public-ips$/,
    );
    expect(code("opentelemetry")).toContain(
      "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT=https://ingest.example.net/v1/logs",
    );
    // The headers variable is percent-encoded: the space as %20.
    expect(code("opentelemetry")).toContain(
      `OTEL_EXPORTER_OTLP_LOGS_HEADERS=Authorization=Bearer%20${KEY}`,
    );
    // The Collector adds /v1/logs to the endpoint itself.
    expect(code("collector")).toContain(
      "endpoint: https://ingest.example.net\n",
    );
    expect(code("vercel")).toContain("https://ingest.example.net/logs\n");
    expect(code("fly")).toContain(
      `HTTP_URL=https://ingest.example.net/logs HTTP_TOKEN=${KEY}`,
    );
    expect(code("cloudflare")).toContain("https://ingest.example.net/v1/logs");
    expect(code("heroku")).toBe(
      `heroku drains:add https://statoss:${KEY}@ingest.example.net/logs/heroku -a <app>`,
    );
    expect(code("json")).toContain("curl https://ingest.example.net/logs \\");
    expect(code("json")).toContain(`Authorization: Bearer ${KEY}`);
  });

  it("notes a fact in one sentence or two, never a reason", () => {
    for (const recipe of filled) {
      const note = recipe.note ?? "";
      expect(note.split(". ").length, recipe.id).toBeLessThanOrEqual(2);
      expect(note, recipe.id).not.toMatch(
        /\b(so|because|like a|which means)\b/i,
      );
    }
    expect(filled.find((r) => r.id === "fly")?.note).toBe(
      "Fly's log shipper, as an app of its own.",
    );
  });

  it("shows placeholders in the docs", () => {
    const docs = logRecipes(placeholderValues("ingest.example.net"));
    expect(docs.map((r) => r.id)).toEqual(filled.map((r) => r.id));
    expect(JSON.stringify(docs)).toContain(
      "https://<key>@ingest.example.net/<app number>",
    );
  });
});
