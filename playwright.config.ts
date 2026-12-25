import { defineConfig, devices } from "@playwright/test";

/**
 * The browser journeys: a built app against a seeded database, at desktop
 * and phone width. `pnpm build` first; `pnpm e2e` seeds, starts and runs.
 * Every screen is measured for sideways overflow (see e2e/journeys.ts).
 */
// E2E_PORT, FRESH_PORT, FAKE_SLACK_PORT, FAKE_SMTP_PORT and FAKE_IDP_PORT let two runs go at
// once, and E2E_DIR (a folder under .e2e/) gives each a database of its own.
// The stand-ins and the journeys read the same variables.
const PORT = Number(process.env.E2E_PORT ?? 3222);
const BASE = `http://localhost:${PORT}`;
const DIR = process.env.E2E_DIR ?? ".e2e";
const DB = `${DIR}/e2e.db`;
/** The stand-in for Slack (e2e/fake-slack.mjs); the journeys know it as FAKE_SLACK too. */
const FAKE_SLACK = `http://localhost:${process.env.FAKE_SLACK_PORT ?? 3223}`;
/** The stand-in identity provider for single sign-on (e2e/fake-idp.mjs). */
const FAKE_IDP = `http://localhost:${process.env.FAKE_IDP_PORT ?? 3225}`;

export default defineConfig({
  testDir: "e2e",
  outputDir: process.env.E2E_DIR ? `${DIR}/results` : "test-results",
  testMatch: /.*\.journey\.ts/,
  fullyParallel: false,
  workers: 1,
  // No retries: the journeys share one seeded database and some of them
  // change it, so a second run would fail for a different reason.
  retries: 0,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  timeout: 60_000,
  use: {
    baseURL: BASE,
    // A control that is not there fails its journey soon, with its name.
    actionTimeout: 15_000,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [
    // Signs the owner in once; sign-in is rate limited, and the dashboard
    // journeys reuse the cookies.
    { name: "setup", testMatch: /auth\.setup\.ts/ },
    {
      name: "desktop",
      use: { ...devices["Desktop Chrome"] },
      dependencies: ["setup"],
    },
    {
      name: "phone",
      use: { ...devices["Pixel 7"] },
      dependencies: ["setup"],
    },
  ],
  webServer: [
    {
      command: "node e2e/fake-slack.mjs",
      url: `${FAKE_SLACK}/health`,
      reuseExistingServer: false,
      timeout: 30_000,
    },
    {
      command: "node e2e/fake-idp.mjs",
      url: `${FAKE_IDP}/health`,
      reuseExistingServer: false,
      timeout: 30_000,
    },
    {
      // The seed runs before the server so the migrations and the rows are
      // there when the first request lands.
      command: `pnpm exec tsx e2e/seed.ts && pnpm next start -p ${PORT}`,
      url: `${BASE}/login`,
      reuseExistingServer: false,
      timeout: 120_000,
      env: {
        DB_PATH: DB,
        BETTER_AUTH_SECRET: "journeys-only-secret",
        SECRETS_KEY: Buffer.alloc(32, 1).toString("base64"),
        APP_URL: BASE,
        // Not the config.yaml of whoever runs this in their checkout.
        CONFIG_PATH: `${DIR}/config.yaml`,
        ROOT_DOMAIN: "statoss.test",
        // This server is Helsinki; the seed's other probers are in Europe,
        // North America and Asia, so the owner can pick the regions that
        // count toward response times and uptime. Nothing polls: the
        // scheduler is off.
        PROBER_NAME: "helsinki",
        HOME_LABEL: "Helsinki, Finland",
        PROBER_PRIORITY: "falkenstein,helsinki,iad,sin",
        // Mail goes to the stand-in (e2e/fake-mail.mjs), so a journey can
        // follow the link in one. The fresh server's journeys have none.
        SMTP_HOST: "localhost",
        SMTP_PORT: process.env.FAKE_SMTP_PORT ?? "3226",
        SMTP_TLS: "0",
        // Errors and logs are on, with a ClickHouse that does not answer (the
        // stand-in has none), so their screens show what SQLite holds. A
        // server with none set up is in e2e/fresh-server.journey.ts.
        CLICKHOUSE_URL: `${FAKE_SLACK}/clickhouse`,
        INTAKE_URL: "https://ingest.statoss.test",
        // No checks: the journeys read what the seed wrote.
        SCHEDULER_DISABLED: "1",
        // A Slack app, with Slack itself played by e2e/fake-slack.mjs.
        SLACK_CLIENT_ID: "journey-client",
        SLACK_CLIENT_SECRET: "journey-secret",
        SLACK_API_URL: FAKE_SLACK,
        // Discord's app and channel webhooks, played by the same stand-in.
        DISCORD_API_URL: FAKE_SLACK,
        // Telegram, Pushover and a Teams workflow, played by it too. The
        // stand-in is on this machine, which alerts may not reach otherwise.
        TELEGRAM_API_URL: FAKE_SLACK,
        PUSHOVER_API_URL: FAKE_SLACK,
        TEAMS_API_URL: FAKE_SLACK,
        // The on-call importer reads PagerDuty there too, and Slack's
        // button presses are signed with this.
        PAGERDUTY_API_URL: `${FAKE_SLACK}/pagerduty`,
        SLACK_SIGNING_SECRET: "journeys-slack-secret",
        ALLOW_PRIVATE_TARGETS: "1",
        DISCORD_CLIENT_ID: "journey-discord",
        DISCORD_CLIENT_SECRET: "journey-discord-secret",
        // Single sign-on against e2e/fake-idp.mjs, which is on this machine.
        SSO_TRUSTED_ORIGINS: FAKE_IDP,
      },
    },
  ],
});
