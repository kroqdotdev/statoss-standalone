import { expect, expectNoOverflow, open, OWNER_STATE, test } from "./journeys";

/**
 * Issue alerts, as the seeded owner. The seed's "Billing worker" app shows
 * on the internal page, where its usual rule opened an alert for each
 * project's "Alert me" issue. Each project works on its own issues and
 * rules, named after it.
 */

test.use({ storageState: OWNER_STATE });

test("an app's alert rule is added, changed and removed", async ({
  page,
}, info) => {
  const p = info.project.name;
  await open(page, "/app/apps");
  await page.getByRole("link", { name: "Billing worker" }).first().click();
  await page.waitForURL(/\/app\/apps\/[\w-]+$/);
  // Rules live on the app's Alert rules tab (the overview links there too).
  await page
    .locator("header")
    .getByRole("link", { name: "Alert rules" })
    .click();
  await page.waitForURL(/\/app\/apps\/[\w-]+\/alerts$/);
  await expect(page.getByText("New and regressed issues")).toBeVisible();
  await expect(
    page.getByText(/New issues, regressions; high priority; once per release/),
  ).toBeVisible();

  await page.getByRole("link", { name: "New alert rule" }).click();
  await page.waitForURL(/\/alerts\/new$/);
  await expectNoOverflow(page, "a new alert rule");
  await page.getByLabel("Name", { exact: true }).fill(`Firefox ${p}`);
  await page
    .getByRole("combobox", { name: "Opens alerts on" })
    .selectOption({ label: "Northwind Internal" });
  await page.getByLabel("A regression").uncheck();
  await page.getByLabel("Events", { exact: true }).fill("100");
  await page.getByLabel("Over", { exact: true }).selectOption("5");
  await page.getByLabel("Environments").fill("production");
  await page.getByLabel("Tags").fill("browser=Firefox");
  await page.getByLabel("How often an issue alerts").selectOption("60");
  await page.getByRole("button", { name: "Create alert rule" }).click();
  await page.waitForURL(/\/app\/apps\/[\w-]+\/alerts$/);
  const row = page.locator("li", { hasText: `Firefox ${p}` });
  await expect(
    row.getByText(
      "New issues, 100 events in 5 minutes; high priority; production; browser=Firefox; at most every hour. On Northwind Internal.",
    ),
  ).toBeVisible();

  await row.getByRole("link", { name: `Firefox ${p}` }).click();
  await page.waitForURL(/\/alerts\/[\w-]+$/);
  await expectNoOverflow(page, "an alert rule");
  await expect(page.getByLabel("Tags")).toHaveValue("browser=Firefox");
  await page.getByLabel("Name", { exact: true }).fill(`Firefox only ${p}`);
  await page.getByLabel("On", { exact: true }).uncheck();
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Saved.")).toBeVisible();

  await page.getByRole("button", { name: "Remove rule" }).click();
  await page.getByRole("button", { name: "Yes, remove it" }).click();
  await page.waitForURL(/\/app\/apps\/[\w-]+\/alerts$/);
  await expect(page.getByText(`Firefox only ${p}`)).toHaveCount(0);
  await expect(page.getByText("New and regressed issues")).toBeVisible();
});

test("an issue's alert leads back to it, and resolving the alert resolves the issue", async ({
  page,
}, info) => {
  const p = info.project.name;
  await open(page, "/app/issues");
  await page.getByRole("link", { name: new RegExp(`Alert me ${p}`) }).click();
  await page.waitForURL(/\/app\/issues\/[\w-]+$/);
  const alerts = page.locator("section", {
    has: page.getByRole("heading", { name: "Alerts" }),
  });
  await expect(
    alerts.getByText(/triggered, New and regressed issues/),
  ).toBeVisible();
  await alerts.getByRole("link", { name: /on Northwind Internal/ }).click();
  await page.waitForURL(/\/app\/p2\/alerts\/[\w-]+$/);
  await expectNoOverflow(page, "an issue's alert");
  await expect(
    page.getByText("Resolving one resolves the other."),
  ).toBeVisible();
  await page.getByRole("button", { name: "Resolve" }).click();
  await expect(
    page.getByText("Resolved", { exact: true }).first(),
  ).toBeVisible();

  await page.getByRole("link", { name: /^BILLING-WORKER-\d+$/ }).click();
  await page.waitForURL(/\/app\/issues\/[\w-]+$/);
  await expect(page.getByRole("button", { name: "Unresolve" })).toBeVisible();
  await expect(
    page.getByText(/Resolved with alert #\d+ \(Owner in the dashboard\)/),
  ).toBeVisible();
});

test("an incident is opened from an issue", async ({ page }, info) => {
  const p = info.project.name;
  await open(page, "/app/issues");
  await page
    .getByRole("link", { name: new RegExp(`Incident me ${p}`) })
    .click();
  await page.waitForURL(/\/app\/issues\/[\w-]+$/);
  await page.getByRole("button", { name: "Open an incident" }).click();
  await expect(page.getByRole("combobox", { name: /^Page/ })).toHaveValue("p2");
  await expect(page.getByLabel("Internal, not on the page")).toBeChecked();
  await page.getByRole("button", { name: "Open incident" }).click();
  await page.waitForURL(/\/app\/p2\/incidents\/[\w-]+$/);
  await expect(
    page.getByText("Internal", { exact: true }).first(),
  ).toBeVisible();
  const issues = page.locator("section", {
    has: page.getByRole("heading", { name: "Issues" }),
  });
  await issues
    .getByRole("link", { name: new RegExp(`Incident me ${p}`) })
    .click();
  await page.waitForURL(/\/app\/issues\/[\w-]+$/);
  const incidents = page.locator("section", {
    has: page.getByRole("heading", { name: "Incidents" }),
  });
  await expect(
    incidents.getByRole("link", { name: new RegExp(`Incident me ${p}`) }),
  ).toBeVisible();
});

test("deleting a page says how many alert rules go with it", async ({
  page,
}) => {
  // The seed's usual rule on the internal page, and any the other project made.
  await open(page, "/app/p2/settings");
  await expect(
    page.getByText(/alert rules? sends? to this page and (is|are) deleted/),
  ).toBeVisible();
});
