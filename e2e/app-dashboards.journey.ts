import type { Page } from "@playwright/test";
import { expect, expectNoOverflow, open, OWNER_STATE, test } from "./journeys";

/**
 * The apps' dashboards, as the seeded owner. The journeys run with a
 * ClickHouse that does not answer, so events read "?" and the charts are
 * left out, while what SQLite holds still shows: the issue counts, and the
 * uptime and alerts of the page an app shows on. The seed's "Checkout API"
 * shows on Northwind, and "Billing worker" on Northwind Internal, where an
 * alert is open for each project's "Alert me" issue until the issue alert
 * journey resolves it.
 */

test.use({ storageState: OWNER_STATE });

/** Opens an app's dashboard from the landing, as someone would. */
async function openApp(page: Page, name: string): Promise<void> {
  await open(page, "/app/dashboards?range=14d");
  await page.getByRole("link", { name, exact: true }).click();
  await page.waitForURL(/\/app\/apps\/[\w-]+/);
  await expectNoOverflow(page, `${name}'s page`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(name);
}

test("the landing has a line per app, each opening its dashboard", async ({
  page,
}) => {
  await open(page, "/app/dashboards?range=14d");
  await expect(
    page.getByText("Events are not available right now."),
  ).toBeVisible();
  const line = page.getByRole("listitem").filter({
    has: page.getByRole("link", { name: "Checkout API", exact: true }),
  });
  // Its events need ClickHouse; its new issues do not.
  await expect(line.getByText("Events", { exact: true })).toBeVisible();
  await expect(
    line.locator("div", { hasText: /^New issues/ }).getByRole("definition"),
  ).toHaveText("9");
  await openApp(page, "Checkout API");
  // The app's page is in its project: the crumb leads there.
  await page
    .getByRole("main")
    .getByRole("link", { name: "Northwind", exact: true })
    .first()
    .click();
  await page.waitForURL(/\/app\/projects\/[\w-]+$/);
});

test("an app's page shows its figures, and the project's overview its page's monitors", async ({
  page,
}) => {
  await openApp(page, "Checkout API");
  await expect(
    page.getByText("Events are not available right now."),
  ).toBeVisible();
  // The filter bar is about this app alone.
  await expect(page.getByRole("radio", { name: "14d" })).toBeVisible();
  await expect(page.getByRole("button", { name: "All apps" })).toHaveCount(0);

  const totals = page.getByRole("region", { name: "Totals" });
  const figure = (label: string) =>
    totals
      .locator("div", { has: page.getByText(label, { exact: true }) })
      .last();
  await expect(figure("events")).toContainText("?");
  // The seed's nine issues all came in the last day.
  await expect(figure("new issues")).toContainText("9");
  await expect(figure("open issues")).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Events by level" }),
  ).toHaveCount(0);
  // The setup is a tab of its own now, with the keys.
  await page
    .getByRole("navigation", { name: /sections$/ })
    .getByRole("link", { name: "Setup" })
    .click();
  await page.waitForURL(/\/setup$/);
  await expectNoOverflow(page, "an app's setup");
  await expect(page.getByRole("heading", { name: "Keys" })).toBeVisible();

  // Where the app's dashboard used to be leads to its page, filters kept.
  const appPath = new URL(page.url()).pathname.replace(/\/setup$/, "");
  const appId = appPath.split("/").at(-1);
  await page.goto(`/app/dashboards/app/${appId}?range=7d`);
  await page.waitForURL(
    (u) => u.pathname === appPath && u.searchParams.get("range") === "7d",
  );

  // The uptime of its status pages is on the project's overview.
  await page
    .getByRole("main")
    .getByRole("link", { name: "Northwind", exact: true })
    .first()
    .click();
  await page.waitForURL(/\/app\/projects\/[\w-]+$/);
  await expectNoOverflow(page, "a project's overview");
  await expect(page.getByRole("main")).toContainText("Checkout is down.");
  const pages = page.locator("section", {
    has: page.getByRole("heading", { name: "Status pages" }),
  });
  await expect(
    pages.getByRole("listitem").filter({ hasText: "Northwind Internal" }),
  ).toContainText("100%");
  // Its apps, each with what it counted and a way to its page.
  const apps = page.locator("section", {
    has: page.getByRole("heading", { name: "Apps", exact: true }),
  });
  await expect(
    apps.getByRole("link", { name: "Billing worker", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "The last 24 hours" }),
  ).toBeVisible();
});

test("a category filters the dashboard and is cleared", async ({
  page,
}, info) => {
  const category = `billing-${info.project.name}`;
  await openApp(page, "Checkout API");
  await page
    .getByLabel("Category", { exact: true })
    .selectOption({ value: category });
  await page.getByRole("button", { name: "Apply" }).click();
  await page.waitForURL(new RegExp(`category=${category}`));
  await expectNoOverflow(page, "a filtered dashboard");
  await expect(page.getByLabel("Category", { exact: true })).toHaveValue(
    category,
  );
  await page.getByRole("link", { name: "Clear", exact: true }).click();
  await page.waitForURL((u) => !u.search.includes("category"));
  await expect(page.getByLabel("Category", { exact: true })).toHaveValue("");
});

test("an app that is not the team's has no dashboard", async ({ page }) => {
  const res = await page.goto("/app/dashboards/app/not-an-app");
  expect(res?.status()).toBe(404);
});
