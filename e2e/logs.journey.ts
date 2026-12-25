import type { Page } from "@playwright/test";
import {
  expect,
  expectNoOverflow,
  open,
  OWNER_STATE,
  showFilters,
  test,
} from "./journeys";

/**
 * Logs, as the seeded owner. The journeys run with a ClickHouse that does
 * not answer, so the area says logs are not available, as it does when the
 * errors box is away; what SQLite holds still works: the search box's
 * reading, saved views in Logs, Issues and Explore, the way to a log alert,
 * the rail and Cmd+K. The lines, the chart, facets, live tail and patterns
 * are checked against a real ClickHouse in src/lib/clickhouse.live.test.ts.
 * Each project names its views after itself, since the desktop and phone
 * runs share one team.
 */

test.use({ storageState: OWNER_STATE });

const UNAVAILABLE = "Logs are not available right now. Try again shortly.";

/**
 * Saves the page's search and filters as a view, from the views menu,
 * which a phone keeps behind "Filters".
 */
async function saveView(page: Page, name: string): Promise<void> {
  await showFilters(page);
  await page.getByRole("button", { name: /^Views/ }).click();
  await page.getByLabel("Save this search as").fill(name);
  await page.getByRole("button", { name: "Save view" }).click();
  await expect(page.getByText(`Saved ${name}.`)).toBeVisible();
  // The menu marks it as a view the page shows.
  await expect(page.getByRole("link", { name, exact: true })).toHaveAttribute(
    "aria-current",
    "page",
  );
  await expectNoOverflow(page, `the views menu after saving ${name}`);
}

/** Opens a saved view from the menu of a fresh page. */
async function openView(page: Page, path: string, name: string) {
  await open(page, path);
  await showFilters(page);
  await page.getByRole("button", { name: /^Views/ }).click();
  await page.getByRole("link", { name, exact: true }).click();
}

test("the Logs screens fit the screen and say logs are not available", async ({
  page,
}) => {
  for (const path of [
    "/app/logs",
    "/app/logs?range=15m",
    "/app/logs?tab=patterns",
    "/app/logs?q=level%3A%3E%3Dwarn&range=7d",
    `/app/logs?from=${Date.now() - 3_600_000}&to=${Date.now()}`,
  ]) {
    await open(page, path);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Logs");
    await expect(page.getByText(UNAVAILABLE)).toBeVisible();
  }
  // A window of its own picks no range, and offers its way back. The
  // ranges are behind "Filters" on a phone, which stays open as the
  // address changes in place.
  await showFilters(page);
  await expect(page.getByRole("radio", { name: "24h" })).toBeVisible();
  await expect(page.getByRole("radio", { checked: true })).toHaveCount(0);
  await page.getByRole("link", { name: "Back to 24h" }).click();
  await page.waitForURL((u) => !u.searchParams.has("from"));
  await expect(page.getByRole("radio", { name: "24h" })).toBeChecked();
});

test("the search box says what does not read, and the range is the area's own", async ({
  page,
}) => {
  await open(page, "/app/logs");
  await page.getByLabel("Search logs").fill("level:>=loud");
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await page.waitForURL(/q=level/);
  await expect(
    page.getByRole("alert").filter({ hasText: "level:" }),
  ).toHaveText("level:>= takes trace, debug, info, warn, error or fatal.");
  await expect(page.getByText(UNAVAILABLE)).toHaveCount(0);
  await expectNoOverflow(page, "a search that does not read");
  // Logs' ranges start at 15 minutes; picking one keeps the search.
  await showFilters(page);
  await page.getByRole("radio", { name: "15m" }).click();
  await page.waitForURL(/range=15m/);
  await expect(page.getByLabel("Search logs")).toHaveValue("level:>=loud");
  // Issues keep their own range.
  await open(page, "/app/issues");
  await showFilters(page);
  await expect(page.getByRole("radio", { name: "14d" })).toBeVisible();
  await expect(page.getByRole("radio", { name: "15m" })).toHaveCount(0);
});

test("a search is saved as a view, opened, renamed and removed", async ({
  page,
}, info) => {
  const p = info.project.name;
  const name = `Checkout ${p}`;
  await open(page, "/app/logs?q=service%3Acheckout&range=7d");
  await saveView(page, name);

  await openView(page, "/app/logs", name);
  await page.waitForURL(/q=service%3Acheckout/);
  const url = new URL(page.url());
  expect(url.searchParams.get("range")).toBe("7d");
  expect(url.searchParams.get("apps")).toBe("all");
  await expect(page.getByLabel("Search logs")).toHaveValue("service:checkout");
  await showFilters(page);
  await expect(page.getByRole("radio", { name: "7d" })).toBeChecked();

  await page.getByRole("button", { name: `Views: ${name}` }).click();
  await page.getByRole("button", { name: `Rename ${name}` }).click();
  await page.getByLabel("Name", { exact: true }).fill(`Checkout lines ${p}`);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  // Focus stays in the menu, on the view under its new name.
  await expect(
    page.getByRole("link", { name: `Checkout lines ${p}`, exact: true }),
  ).toBeFocused();
  await page
    .getByRole("button", { name: `Remove Checkout lines ${p}` })
    .click();
  await expect(
    page.getByRole("button", { name: "Remove", exact: true }),
  ).toBeFocused();
  await page.getByRole("button", { name: "Keep" }).click();
  await expect(
    page.getByRole("button", { name: `Remove Checkout lines ${p}` }),
  ).toBeFocused();
  await page.keyboard.press("Enter");
  await page.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(
    page.getByRole("link", { name: `Checkout lines ${p}`, exact: true }),
  ).toHaveCount(0);
  await expect(page.getByLabel("Save this search as")).toBeFocused();
  // Escape closes the menu and puts focus back on its button.
  await page.keyboard.press("Escape");
  await expect(page.getByLabel("Save this search as")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^Views/ })).toBeFocused();
});

test("Issues and Explore keep views too", async ({ page }, info) => {
  const p = info.project.name;
  await open(page, "/app/issues?tab=review&sort=first");
  await saveView(page, `Review ${p}`);
  await openView(page, "/app/issues", `Review ${p}`);
  await page.waitForURL(/tab=review/);
  expect(new URL(page.url()).searchParams.get("sort")).toBe("first");
  await expect(page.getByRole("link", { name: "For review" })).toHaveAttribute(
    "aria-current",
    "page",
  );

  await open(page, "/app/explore?q=timeout");
  await saveView(page, `Timeouts ${p}`);
  await openView(page, "/app/explore", `Timeouts ${p}`);
  await page.waitForURL(/q=timeout/);
  await expect(page.getByLabel("Search events")).toHaveValue("timeout");
  // A view of another area's is not opened here.
  await open(page, "/app/issues");
  await showFilters(page);
  await page.getByRole("button", { name: /^Views/ }).click();
  await expect(
    page.getByRole("link", { name: `Timeouts ${p}`, exact: true }),
  ).toHaveCount(0);
});

test("a log alert starts from the search, for the app picked", async ({
  page,
}) => {
  await open(page, "/app/logs?q=level%3Aerror");
  // Two apps: the app is asked for first.
  await page.getByRole("button", { name: "New log alert" }).click();
  await page.getByLabel("App").selectOption({ label: "Billing worker" });
  const go = page.getByRole("link", { name: "Continue" });
  await expect(go).toHaveAttribute(
    "href",
    /^\/app\/apps\/[\w-]+\/log-alerts\/new\?q=level%3Aerror$/,
  );
  await expectNoOverflow(page, "picking the app for a log alert");
});

test("Logs is an area of its own beside Explore, and in Cmd+K", async ({
  page,
}) => {
  await open(page, "/app/explore");
  // The sidebar on a wide screen, the sheet behind Menu on a phone.
  const menu = page.getByRole("button", { name: "Menu", exact: true });
  if (await menu.isVisible()) await menu.click();
  const areas = page.locator('[aria-label="Areas"]:visible');
  await areas.getByRole("link", { name: "Logs", exact: true }).click();
  await page.waitForURL((u) => u.pathname === "/app/logs");
  if (await menu.isVisible()) await menu.click();
  await expect(
    page
      .locator('[aria-label="Areas"]:visible')
      .getByRole("link", { name: "Logs", exact: true }),
  ).toHaveAttribute("aria-current", "page");
  if (await menu.isVisible()) await page.keyboard.press("Escape");

  await open(page, "/app/issues");
  await page.keyboard.press("ControlOrMeta+k");
  await page.getByRole("combobox", { name: "Find" }).fill("log pat");
  await expect(
    page.getByRole("option", { name: /Log patterns/ }),
  ).toBeVisible();
  await page.keyboard.press("Enter");
  await page.waitForURL(/\/app\/logs\?tab=patterns/);
  await expect(page.getByText(UNAVAILABLE)).toBeVisible();
});

test("an issue's page has its logs, and says when they are not available", async ({
  page,
}) => {
  await open(page, "/app/issues");
  await page.getByRole("link", { name: /Payment provider timed out/ }).click();
  await page.waitForURL(/\/app\/issues\/[\w-]+$/);
  await expectNoOverflow(page, "an issue's page with its logs");
  await expect(page.getByRole("heading", { name: "Logs" })).toBeVisible();
  await expect(page.getByText(UNAVAILABLE)).toBeVisible();
});
