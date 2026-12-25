import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openDb } from "@/db";
import { incident, incidentTemplate } from "@/db/schema";
import { applyConfig, loadConfig } from "./index";

/**
 * config.example.yaml and incidents.example/ at the root of the repository
 * are what people copy, so they must load as they are, with every
 * variable they name set.
 */

vi.mock("../incident-ops", { spy: true });

const ROOT = join(__dirname, "..", "..", "..");
const EXAMPLE = join(ROOT, "config.example.yaml");

/** A value of the right shape for each ${NAME} in the example. */
const VARIABLES: Record<string, string> = {
  ADMIN_PASSWORD: "a-long-example-password",
  SMTP_PASS: "smtp-password",
  SLACK_WEBHOOK_URL: "https://hooks.slack.com/services/T000/B000/XXXX",
  DISCORD_WEBHOOK_URL: "https://discord.com/api/webhooks/1/abc",
  WEBHOOK_SECRET: "webhook-secret",
  PAGERDUTY_KEY: "0123456789abcdef0123456789abcdef",
  OPSGENIE_KEY: "01234567-89ab-cdef-0123-456789abcdef",
  NTFY_TOKEN: "tk_example",
  TELEGRAM_BOT_TOKEN: "123456789:AAH4aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  PUSHOVER_USER_KEY: "a".repeat(30),
  PUSHOVER_APP_TOKEN: "b".repeat(30),
  TEAMS_WORKFLOW_URL:
    "https://prod-1.westeurope.logic.azure.com/workflows/abc/triggers/manual",
  API_TOKEN: "api-token",
  BACKUP_HEARTBEAT_TOKEN: "backup-heartbeat-1",
  INTERNAL_PAGE_PASSWORD: "internal-password",
  INTERNAL_EMBED_KEY: "internal-embed-1",
};

let open: ReturnType<typeof openDb>;

beforeEach(() => {
  for (const [name, value] of Object.entries(VARIABLES))
    vi.stubEnv(name, value);
  open = openDb(":memory:");
});
afterEach(() => {
  open.sqlite.close();
  vi.unstubAllEnvs();
});

it("loads config.example.yaml without a mistake or a warning", () => {
  const { config, warnings } = loadConfig(EXAMPLE);
  expect(warnings).toEqual([]);
  expect(config.pages.map((p) => p.name)).toEqual(["Example", "Internal"]);
});

it("applies the example with the example incidents", async () => {
  const { config } = loadConfig(EXAMPLE);
  const warnings: string[] = [];
  await applyConfig(open, config, {
    incidents: join(ROOT, "incidents.example"),
    now: Date.parse("2027-03-15T12:00:00Z"),
    warn: (m) => warnings.push(m),
  });
  expect(warnings).toEqual([]);
  const made = (id: string) =>
    open.db.select().from(incident).where(eq(incident.id, id)).get();
  expect(made("2027-03-12-elevated-api-errors")).toMatchObject({
    status: "resolved",
    impact: "partial",
  });
  expect(made("2027-03-14-slow-uploads")).toMatchObject({
    status: "monitoring",
  });
  expect(
    open.db
      .select({ name: incidentTemplate.name })
      .from(incidentTemplate)
      .all(),
  ).toEqual([{ name: "outage" }, { name: "outage" }]);
});
