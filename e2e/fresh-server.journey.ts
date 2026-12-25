import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import type { Locator } from "@playwright/test";
import { FRESH, startFresh, type FreshServer } from "./fresh-server";
import {
  E2E_DIR,
  expect,
  expectNoOverflow,
  FAKE_SLACK,
  open,
  settingField,
  settingForm,
  test,
} from "./journeys";

/**
 * A new installation, from its first visit on: an empty database and
 * nothing in the environment. The first account is the admin's; the admin
 * makes a page with a monitor, changes the server's settings and adds a
 * prober. The server and its checks are the journey's own, started per
 * project (e2e/fresh-server.ts).
 */

test.describe.configure({ mode: "serial" });

const ADMIN_STATE = `${E2E_DIR}/fresh-admin.json`;
const SIGNED_OUT = { cookies: [], origins: [] };

let server: FreshServer;

test.use({ baseURL: FRESH });

test.beforeAll(async () => {
  server = await startFresh(test.info().project.name);
});

test.afterAll(async () => {
  await server?.stop();
});

test("the first visitor makes the admin account, a page and its first monitor", async ({
  page,
}) => {
  // Nobody to log in as yet, so every way in leads to sign-up.
  for (const path of ["/", "/login", "/app"]) {
    await page.goto(path);
    await page.waitForURL((u) => u.pathname === "/signup");
  }
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(
    "Make the admin account",
  );
  await expect(page.getByRole("link", { name: "Log in" })).toHaveCount(0);
  await expectNoOverflow(page, "sign-up on a fresh server");
  await page.getByLabel("Name").fill("Ada Admin");
  await page.getByLabel("Email").fill("ada@example.com");
  await page.getByLabel("Password").fill("fresh-Passw0rd");
  await page.getByRole("button", { name: "Create account" }).click();

  // No mail server, so no address to confirm: signed in, at the first page.
  await page.waitForURL((u) => u.pathname === "/app/new");
  await expectNoOverflow(page, "the first page of a fresh server");
  await page.getByLabel("Site to check").fill(`${FAKE_SLACK}/health`);
  await page.getByLabel("Page name").fill("Acme");
  await page.getByRole("button", { name: "Create the page" }).click();
  await page.waitForURL(/\/app\/[^/]+\/monitors/);
  await expect(page.locator("main")).toContainText(
    `${new URL(FAKE_SLACK).host}/health`,
  );
  // This server checks it, without a prober.
  await expect
    .poll(
      async () => {
        const res = await page.request.get("/s/acme/status.json");
        const { monitors } = (await res.json()) as {
          monitors: Array<{ status: string }>;
        };
        return monitors.map((m) => m.status);
      },
      { timeout: 40_000 },
    )
    .toEqual(["up"]);
  await page.context().storageState({ path: ADMIN_STATE });
});

test("the only page is at the server's own address, and strangers cannot sign up", async ({
  page,
}) => {
  await open(page, "/");
  await expect(page).toHaveURL(`${FRESH}/`);
  await expect(page.getByRole("heading", { level: 1 })).toContainText("Acme");
  await open(page, "/login");
  await expect(
    page.getByRole("link", { name: "Create an account" }),
  ).toHaveCount(0);
  await open(page, "/signup");
  await expect(page.locator("body")).toContainText(
    "This server takes new accounts by invitation only.",
  );
});

test.describe("the admin", () => {
  test.use({ storageState: ADMIN_STATE });

  test("changes the server's name, front page and sign-up, and each applies", async ({
    page,
    browser,
  }) => {
    await open(page, "/app");
    const menu = page.getByRole("button", { name: "Menu", exact: true });
    if (await menu.isVisible()) await menu.click();
    await page
      .locator('[aria-label="Areas"]:visible')
      .getByRole("link", { name: "Server", exact: true })
      .click();
    await page.waitForURL((u) => u.pathname === "/app/server");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Server");
    await expectNoOverflow(page, "Server");
    // The address the first account was made on is kept as the server's.
    await expect(settingField(settingForm(page, "address"))).toHaveValue(FRESH);
    const save = async (key: string, change: (f: Locator) => Promise<void>) => {
      const form = settingForm(page, key);
      await change(settingField(form));
      await form.getByRole("button", { name: "Save" }).click();
      // Set here now, so there is a default to go back to.
      await expect(
        form.getByRole("button", { name: "Reset to default" }),
      ).toBeVisible();
    };
    await save("appName", (field) => field.fill("Acme status"));
    await save("homePage", (field) => field.fill("dashboard"));
    await save("signup", async (field) => {
      await field.selectOption("open");
    });
    await expectNoOverflow(page, "Server after three changes");
    await page.reload();
    await expect(settingField(settingForm(page, "appName"))).toHaveValue(
      "Acme status",
    );
    await expect(
      page.locator('a[aria-label="Acme status, now"]').first(),
    ).toBeAttached();

    // A stranger: the front page is the dashboard's, and sign-up is open.
    const other = await browser.newContext({
      baseURL: FRESH,
      storageState: SIGNED_OUT,
    });
    const theirs = await other.newPage();
    await theirs.goto("/");
    await theirs.waitForURL((u) => u.pathname === "/login");
    await theirs.getByRole("link", { name: "Create an account" }).click();
    await theirs.waitForURL((u) => u.pathname === "/signup");
    await expect(theirs.getByRole("heading", { level: 1 })).toHaveText(
      "Create an account",
    );
    await theirs.getByLabel("Name").fill("Bo");
    await theirs.getByLabel("Email").fill("bo@example.com");
    await theirs.getByLabel("Password").fill("second-Passw0rd");
    await theirs.getByRole("button", { name: "Create account" }).click();
    await theirs.waitForURL((u) => u.pathname === "/app/new");
    // The second account is not the admin's.
    for (const path of ["/app/server", "/app/probers"])
      expect((await theirs.goto(path))?.status(), path).toBe(404);
    await other.close();

    // Back to the default, and the form shows it.
    for (const [key, before] of [
      ["appName", "StatOSS"],
      ["homePage", ""],
      ["signup", "invite"],
    ]) {
      const form = settingForm(page, key);
      await form.getByRole("button", { name: "Reset to default" }).click();
      await expect(
        form.getByRole("button", { name: "Reset to default" }),
      ).toHaveCount(0);
      await expect(settingField(form)).toHaveValue(before);
    }
  });

  test("a value the server cannot use is refused and not kept", async ({
    page,
  }) => {
    await open(page, "/app/server");
    const form = settingForm(page, "address");
    await settingField(form).fill("not an address");
    await form.getByRole("button", { name: "Save" }).click();
    await expect(form.getByRole("alert")).toBeVisible();
    await page.reload();
    await expect(settingField(form)).toHaveValue(FRESH);
  });

  test("reads that errors and logs are off, and how to turn them on", async ({
    page,
  }) => {
    for (const path of [
      "/app/issues",
      "/app/logs",
      "/app/explore",
      "/app/releases",
      "/app/dashboards",
    ]) {
      await open(page, path);
      await expect(
        page.getByText("Errors and logs are off on this server"),
        path,
      ).toBeVisible();
    }
    await page.getByRole("link", { name: "Set up ClickHouse" }).click();
    await page.waitForURL((u) => u.pathname === "/docs/clickhouse");
    await expectNoOverflow(page, "the ClickHouse docs");
  });

  test("adds a prober with the command on Probers, moves it and removes it", async ({
    page,
    context,
  }) => {
    test.setTimeout(90_000);
    await context.grantPermissions(["clipboard-read", "clipboard-write"], {
      origin: FRESH,
    });
    await open(page, "/app/probers");
    // Made by the server, since nobody set one, and kept by the database.
    const { PROBER_SECRET: secret } = JSON.parse(
      readFileSync(`${server.dir}/secrets.json`, "utf8"),
    ) as { PROBER_SECRET: string };
    const main = page.locator("main");
    await expect(main).toContainText("No prober has polled yet");
    // Docker first, with the secret hidden until it is asked for.
    const command = main.locator("pre").first();
    await expect(command).toContainText("docker run -d");
    await expect(command).toContainText(`STATOSS_URL=${FRESH}`);
    await expect(command).not.toContainText(secret);
    await main.getByRole("button", { name: "Show the secret" }).click();
    await expect(command).toContainText(`PROBER_SECRET=${secret}`);
    await expectNoOverflow(page, "Probers with the secret shown");
    await main.getByRole("radio", { name: "Fly.io" }).click();
    await main.getByRole("combobox", { name: /^Region/ }).selectOption("iad");
    await expect(command).toContainText("--region iad");
    await expectNoOverflow(page, "Probers with the Fly.io command");
    await main.getByRole("radio", { name: "Node" }).click();
    await main.getByRole("button", { name: "Copy the node command" }).click();
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    expect(copied).toContain(`PROBER_SECRET=${secret}`);

    // The copied command, run as it is from the prober's own folder: this
    // checkout has the one it clones.
    const run = copied.split("\n").slice(2).join("\n");
    expect(copied.split("\n")[1]).toBe("cd statoss-standalone/prober");
    expect(existsSync("prober/prober.mjs")).toBe(true);
    const { PATH, HOME } = process.env;
    const prober: ChildProcess = spawn("sh", ["-c", `exec env ${run}`], {
      cwd: "prober",
      env: { PATH, HOME, NODE_ENV: "production" },
      stdio: "ignore",
    });
    const row = main.locator("li", { hasText: "office" });
    try {
      await expect(async () => {
        await page.reload();
        await expect(row).toContainText("Online", { timeout: 1_000 });
      }).toPass({ timeout: 20_000 });
      await expect(row).toContainText("Office");
      await expectNoOverflow(page, "Probers with one online");
      // It is asked for checks beside this server.
      await expect(async () => {
        await page.reload();
        await expect(row).toContainText(/[1-9]\d* checks? since/, {
          timeout: 1_000,
        });
      }).toPass({ timeout: 40_000 });

      await row.locator("summary").click();
      await row.getByLabel("Name shown").fill("Head office");
      await row.getByRole("button", { name: "Save" }).first().click();
      await expect(row.locator("summary")).toContainText("Head office");
      await row.getByLabel("Region").fill("Europe");
      await row.getByRole("button", { name: "Save" }).last().click();
      await expect(row).toContainText("In Europe now.");
      await expect(row.locator("summary")).toContainText("Europe");
      await expectNoOverflow(page, "a prober's settings");
    } finally {
      prober.kill("SIGKILL");
    }
    // The menu asks once more before it goes.
    await row.getByRole("button", { name: "Remove", exact: true }).click();
    await row.getByRole("button", { name: "Yes, remove it" }).click();
    await expect(row).toHaveCount(0);
  });
});
