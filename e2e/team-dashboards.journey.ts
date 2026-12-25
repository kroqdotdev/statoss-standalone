import type { Page } from "@playwright/test";
import { expect, expectNoOverflow, open, OWNER_STATE, test } from "./journeys";

/**
 * The team's own dashboards, and Explore's "Add to dashboard" and "Create
 * alert", as the seeded owner. The journeys run with a ClickHouse that does
 * not answer, so chart widgets say events are not available. Each project
 * makes its own dashboards, named after it.
 */

test.use({ storageState: OWNER_STATE });

function widget(page: Page, title: string) {
  return page.locator("section", {
    has: page.getByRole("heading", { name: title, exact: true }),
  });
}

async function widgetTitles(page: Page): Promise<string[]> {
  return page
    .locator("section[data-widget] h2")
    .allTextContents()
    .then((t) => t.map((x) => x.trim()));
}

test("a dashboard is made, its widgets added, changed, moved and removed, then it is renamed and removed", async ({
  page,
}, info) => {
  const p = info.project.name;
  await open(page, "/app/dashboards/new");
  await page
    .getByRole("textbox", { name: "Name", exact: true })
    .fill(`Board ${p}`);
  await page.getByRole("button", { name: "Create dashboard" }).click();
  await page.waitForURL(/\/app\/dashboards\/[\w-]+$/);
  await expectNoOverflow(page, "a new dashboard");
  await expect(
    page.getByRole("heading", { level: 1, name: `Board ${p}` }),
  ).toBeVisible();
  await expect(page.getByText("No widgets yet.")).toBeVisible();

  // A number, which reads ClickHouse, and a line of text, which does not.
  await page.getByRole("button", { name: "Add a widget" }).click();
  await expectNoOverflow(page, "a new widget");
  await page
    .getByRole("combobox", { name: "Kind", exact: true })
    .selectOption({ label: "Number" });
  await page
    .getByRole("textbox", { name: "Title", exact: true })
    .fill(`Errors ${p}`);
  await page.getByRole("button", { name: "Add widget" }).click();
  await expect(
    widget(page, `Errors ${p}`).getByText(
      "Events are not available right now.",
    ),
  ).toBeVisible();

  await page.getByRole("button", { name: "Add a widget" }).click();
  await page
    .getByRole("combobox", { name: "Kind", exact: true })
    .selectOption({ label: "Text" });
  await page
    .getByRole("textbox", { name: "Title", exact: true })
    .fill(`Notes ${p}`);
  await page
    .getByRole("textbox", { name: "Text", exact: true })
    .fill("Deploys go out on Tuesdays.");
  await page
    .getByRole("combobox", { name: "Width", exact: true })
    .selectOption({ label: "Full" });
  await page.getByRole("button", { name: "Add widget" }).click();
  await expect(
    widget(page, `Notes ${p}`).getByText("Deploys go out on Tuesdays."),
  ).toBeVisible();
  await expectNoOverflow(page, "a dashboard with widgets");

  // Edited, then moved above the number.
  const notes = widget(page, `Notes ${p}`);
  await notes.getByRole("button", { name: "Edit", exact: true }).click();
  await expectNoOverflow(page, "a widget's settings");
  await notes
    .getByRole("textbox", { name: "Title", exact: true })
    .fill(`Deploy notes ${p}`);
  await notes.getByRole("button", { name: "Save", exact: true }).click();
  const deployNotes = widget(page, `Deploy notes ${p}`);
  await expect(deployNotes).toBeVisible();
  expect(await widgetTitles(page)).toEqual([
    `Errors ${p}`,
    `Deploy notes ${p}`,
  ]);
  await deployNotes
    .getByRole("button", { name: "Move up", exact: true })
    .click();
  await expect
    .poll(() => widgetTitles(page))
    .toEqual([`Deploy notes ${p}`, `Errors ${p}`]);
  await expect(
    widget(page, `Deploy notes ${p}`).getByRole("button", { name: "Move up" }),
  ).toBeDisabled();

  // The number removed, after a second press.
  const errors = widget(page, `Errors ${p}`);
  await errors.getByRole("button", { name: "Remove", exact: true }).click();
  await errors
    .getByRole("button", { name: "Yes, remove it", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: `Errors ${p}`, exact: true }),
  ).toHaveCount(0);
  expect(await widgetTitles(page)).toEqual([`Deploy notes ${p}`]);

  // Renamed, then removed.
  const name = page.locator("section", {
    has: page.getByRole("heading", { name: "Name", exact: true }),
  });
  await name
    .getByRole("textbox", { name: "Name", exact: true })
    .fill(`Renamed ${p}`);
  await name.getByRole("button", { name: "Save", exact: true }).click();
  await expect(name.getByText("Saved.")).toBeVisible();
  await expect(
    page.getByRole("heading", { level: 1, name: `Renamed ${p}` }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Remove dashboard" }).click();
  await page.getByRole("button", { name: "Yes, remove it" }).click();
  await page.waitForURL(/\/app\/dashboards$/);
});

test("Explore's search goes onto a new dashboard as a bar widget", async ({
  page,
}, info) => {
  const p = info.project.name;
  await open(
    page,
    `/app/explore?q=${encodeURIComponent("timeout")}&level=warning`,
  );
  await page.getByRole("button", { name: "Add to dashboard" }).click();
  await expectNoOverflow(page, "Explore's add to dashboard");
  await page
    .getByRole("combobox", { name: "Dashboard", exact: true })
    .selectOption({ label: "A new dashboard" });
  await page
    .getByRole("textbox", { name: "Name", exact: true })
    .fill(`Explored ${p}`);
  await expect(
    page.getByRole("textbox", { name: "Title", exact: true }),
  ).toHaveValue("Events: Warning, timeout");
  await page.getByRole("button", { name: "Add", exact: true }).click();
  await page.waitForURL(/\/app\/dashboards\/[\w-]+$/);
  await expect(
    page.getByRole("heading", { level: 1, name: `Explored ${p}` }),
  ).toBeVisible();
  const added = widget(page, "Events: Warning, timeout");
  await expect(
    added.getByText("Events are not available right now."),
  ).toBeVisible();
  // What it searched for comes back in its settings.
  await added.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(
    added.getByRole("combobox", { name: "Kind", exact: true }),
  ).toHaveValue("bar");
  await expect(
    added.getByRole("combobox", { name: "Group by", exact: true }),
  ).toHaveValue("level");
  await expect(
    // Its hint is part of its name.
    added.getByRole("textbox", { name: /^Search/ }),
  ).toHaveValue("timeout");
  await expect(
    added.getByRole("checkbox", { name: "Warning", exact: true }),
  ).toBeChecked();
  await page.getByRole("button", { name: "Remove dashboard" }).click();
  await page.getByRole("button", { name: "Yes, remove it" }).click();
  await page.waitForURL(/\/app\/dashboards$/);
});

test("Explore's New alert rule carries the search into the rule form", async ({
  page,
}, info) => {
  const p = info.project.name;
  const q = `route:/checkout category:billing-${p}`;
  await open(page, `/app/explore?q=${encodeURIComponent(q)}&level=warning`);
  await page.getByRole("button", { name: "New alert rule" }).click();
  await expectNoOverflow(page, "Explore's create alert");
  await page
    .getByRole("combobox", { name: "App", exact: true })
    .selectOption({ label: "Checkout API" });
  await page.getByRole("link", { name: "Continue" }).click();
  await page.waitForURL(/\/app\/apps\/[\w-]+\/alerts\/new\?/);
  await expectNoOverflow(page, "a rule from Explore");
  await expect(page.getByLabel("Tags")).toHaveValue("route=/checkout");
  await expect(
    page.getByRole("combobox", { name: "Level", exact: true }),
  ).toHaveValue("warning");
  await expect(
    page.locator(`input[name="category"][value="billing-${p}"]`),
  ).toBeChecked();
});
