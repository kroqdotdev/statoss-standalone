import { expect, expectNoOverflow, open, OWNER_STATE, test } from "./journeys";

/**
 * Log alerts and Settings, Logs, as the seeded owner. The journeys have
 * with a ClickHouse that does not answer, so the rule form's count and the
 * usage say they are not available. Each project makes its own rule, named
 * after it, on the seed's "Billing worker".
 */

test.use({ storageState: OWNER_STATE });

test("an app's log alert is added, changed and removed", async ({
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
  const appUrl = page.url();
  const section = page.locator("section", {
    has: page.getByRole("heading", { name: "Log rules" }),
  });
  await expect(section).toBeVisible();

  await section.getByRole("link", { name: "New log alert" }).click();
  await page.waitForURL(/\/log-alerts\/new$/);
  await expectNoOverflow(page, "a new log alert");
  await page.getByLabel("Name", { exact: true }).fill(`Timeouts ${p}`);
  await page
    .getByRole("combobox", { name: "Opens alerts on" })
    .selectOption({ label: "Northwind Internal" });
  await page
    .getByRole("textbox", { name: /^Search/ })
    .fill("timeout service:billing");
  await page.getByLabel("Condition").selectOption("match");
  await page.getByLabel("Lines", { exact: true }).fill("5");
  await page.getByLabel("Minutes", { exact: true }).fill("10");
  await page.getByLabel("Fire after it holds for").fill("2");
  await page.getByLabel("Resolve after it is false for").fill("5");
  await page.getByLabel("Environments").fill("production");
  await expect(
    page.getByText("Logs are not available right now."),
  ).toBeVisible();
  await page.getByRole("button", { name: "Create log alert" }).click();
  await page.waitForURL(/\/app\/apps\/[\w-]+\/alerts$/);
  const row = section.locator("li", { hasText: `Timeouts ${p}` });
  await expect(
    row.getByText(
      "At least 5 lines in 10 minutes; timeout service:billing; production; fires after 2 minutes. On Northwind Internal.",
    ),
  ).toBeVisible();

  await row.getByRole("link", { name: `Timeouts ${p}` }).click();
  await page.waitForURL(/\/log-alerts\/[\w-]+$/);
  await expectNoOverflow(page, "a log alert");
  await expect(page.getByRole("textbox", { name: /^Search/ })).toHaveValue(
    "timeout service:billing",
  );
  await page.getByLabel("Name", { exact: true }).fill(`Billing quiet ${p}`);
  await page.getByLabel("Condition").selectOption("absent");
  await expect(page.getByLabel("Lines", { exact: true })).toHaveCount(0);
  await page.getByLabel("Minutes", { exact: true }).fill("60");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Saved.")).toBeVisible();

  await page.goto(appUrl);
  await expect(
    section
      .locator("li", { hasText: `Billing quiet ${p}` })
      .getByText(/^No lines in an hour; timeout service:billing; production;/),
  ).toBeVisible();
  await section.getByRole("link", { name: `Billing quiet ${p}` }).click();
  await page.waitForURL(/\/log-alerts\/[\w-]+$/);
  await page.getByRole("button", { name: "Remove log alert" }).click();
  await expect(page.getByText("Remove this log alert?")).toBeVisible();
  await page.getByRole("button", { name: "Yes, remove it" }).click();
  await page.waitForURL(/\/app\/apps\/[\w-]+\/alerts$/);
  await expect(page.getByText(`Billing quiet ${p}`)).toHaveCount(0);

  // The Logs area's "New log alert" opens the form with its search.
  await open(
    page,
    `${new URL(appUrl).pathname.replace(/\/alerts$/, "")}/log-alerts/new?q=${encodeURIComponent("level:error service:billing")}`,
  );
  await expect(page.getByRole("textbox", { name: /^Search/ })).toHaveValue(
    "level:error service:billing",
  );
});

test("Settings, Logs shows the cap and keeps a new one", async ({ page }) => {
  await open(page, "/app/account/logs");
  await expect(page.getByRole("heading", { name: "Today" })).toBeVisible();
  await expect(
    page.getByText("Usage is not available right now.").first(),
  ).toBeVisible();
  await expect(
    page.getByText(
      "Lines already stored keep the retention they were stored with.",
    ),
  ).toBeVisible();
  await page.getByLabel("Daily cap").fill("2048");
  await page.getByLabel("Keep lines for").selectOption("30");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Saved.")).toBeVisible();
  await page.reload();
  await expect(page.getByLabel("Daily cap")).toHaveValue("2048");
  await expect(page.getByLabel("Keep lines for")).toHaveValue("30");
});

test("a dashboard takes log lines by service and a log stream", async ({
  page,
}, info) => {
  const p = info.project.name;
  const widget = (title: string) =>
    page.locator("section", {
      has: page.getByRole("heading", { name: title, exact: true }),
    });
  await open(page, "/app/dashboards/new");
  await page
    .getByRole("textbox", { name: "Name", exact: true })
    .fill(`Logs ${p}`);
  await page.getByRole("button", { name: "Create dashboard" }).click();
  await page.waitForURL(/\/app\/dashboards\/[\w-]+$/);

  await page.getByRole("button", { name: "Add a widget" }).click();
  await page
    .getByRole("combobox", { name: "Measure", exact: true })
    .selectOption({ label: "Log lines" });
  await page
    .getByRole("combobox", { name: "Group by", exact: true })
    .selectOption({ label: "Service" });
  await page.getByRole("textbox", { name: /^Search/ }).fill("level:error");
  await expect(page.getByText("Levels", { exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Add widget" }).click();
  await expect(
    widget("Log lines by service").getByText(
      "Logs are not available right now.",
    ),
  ).toBeVisible();

  await page.getByRole("button", { name: "Add a widget" }).click();
  await page
    .getByRole("combobox", { name: "Kind", exact: true })
    .selectOption({ label: "Log stream" });
  await expect(
    page.getByRole("combobox", { name: "Measure", exact: true }),
  ).toHaveCount(0);
  await page.getByRole("textbox", { name: /^Search/ }).fill("timeout");
  await page.getByRole("button", { name: "Add widget" }).click();
  await expect(
    widget("Log stream").getByText("Logs are not available right now."),
  ).toBeVisible();
  await expectNoOverflow(page, "a dashboard with log widgets");
});
