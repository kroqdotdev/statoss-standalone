import type { Page } from "@playwright/test";
import { expect, expectNoOverflow, open, OWNER_STATE, test } from "./journeys";

/**
 * An app's levels, categories and fields, as the seeded owner. The seed's
 * "Checkout API" events named a level of its own, a tag, and a category
 * with a misspelling of it, one pair per project, which each project keeps,
 * renames and merges before it adds a rule and undoes that.
 */

test.use({ storageState: OWNER_STATE });

function section(page: Page, name: string) {
  return page.locator("section", {
    has: page.getByRole("heading", { name, exact: true }),
  });
}

test("seen values are kept, renamed and merged, and a rule is added and undone", async ({
  page,
}, info) => {
  const p = info.project.name;
  const billing = `billing-${p}`;
  const biling = `biling-${p}`;
  await open(page, "/app/apps");
  await page.getByRole("link", { name: "Checkout API" }).first().click();
  await page.waitForURL(/\/app\/apps\/[\w-]+$/);
  const summary = section(page, "Schema");
  await expect(summary.getByText(/\d+ seen, not kept\./)).toBeVisible();
  await summary.getByRole("link", { name: "Schema", exact: true }).click();
  await page.waitForURL(/\/app\/apps\/[\w-]+\/schema$/);
  await expectNoOverflow(page, "an app's levels, categories and fields");
  await expect(page.getByRole("link", { name: "Schema" })).toHaveAttribute(
    "aria-current",
    "page",
  );

  const levels = section(page, "Levels");
  const level = levels
    .getByRole("listitem")
    .filter({ has: page.getByText("payment-failed", { exact: true }) });
  await expect(level.getByText("Seen", { exact: true })).toBeVisible();
  await expect(level.getByText(/Ranks as Error, 18\./)).toBeVisible();
  await expect(
    section(page, "Fields").getByText("route", { exact: true }),
  ).toBeVisible();

  const categories = section(page, "Categories");
  const row = (key: string) =>
    categories
      .getByRole("listitem")
      .filter({ has: page.getByText(key, { exact: true }) });

  // Kept, then renamed.
  await expect(row(billing).getByText("Seen", { exact: true })).toBeVisible();
  await row(billing).getByRole("button", { name: "Keep", exact: true }).click();
  await expect(row(billing).getByText("Seen", { exact: true })).toHaveCount(0);
  await row(billing).getByRole("button", { name: "Edit", exact: true }).click();
  await expectNoOverflow(page, "a category's settings");
  await row(billing).getByLabel("Label").fill(`Billing team ${p}`);
  await row(billing).getByRole("button", { name: "Save", exact: true }).click();
  await expect(
    row(billing).getByText(`Billing team ${p}`, { exact: true }),
  ).toBeVisible();

  // The misspelling merged into it, after a second press.
  await row(biling)
    .getByRole("button", { name: "Merge into", exact: true })
    .click();
  await row(biling)
    .getByRole("combobox", { name: /^Into/ })
    .selectOption(billing);
  await row(biling).getByRole("button", { name: "Merge", exact: true }).click();
  await expect(row(biling).getByText(`Reads as ${billing}.`)).toHaveCount(0);
  await row(biling)
    .getByRole("button", { name: "Yes, merge", exact: true })
    .click();
  await expect(row(biling).getByText(`Reads as ${billing}.`)).toBeVisible();
  await expect(
    row(biling).getByRole("button", { name: "Unmerge", exact: true }),
  ).toBeVisible();

  // A rule that sorts the payments logger's events into it.
  const rules = section(page, "Rules");
  const rule = `When the logger is "payments-${p}": category ${billing}`;
  await rules.getByRole("button", { name: "Add a rule", exact: true }).click();
  await expectNoOverflow(page, "a new rule");
  await rules.getByRole("combobox", { name: /^When/ }).selectOption("logger");
  await rules.getByRole("combobox", { name: /^Match/ }).selectOption("is");
  await rules.getByLabel("Value").fill(`payments-${p}`);
  await rules
    .getByRole("combobox", { name: /^Sets category/ })
    .selectOption(billing);
  await rules.getByRole("button", { name: "Add rule", exact: true }).click();
  await expect(rules.getByText(rule, { exact: true })).toBeVisible();
  await expect(rules.getByText("Added.", { exact: true })).toBeVisible();

  // The category stays while the rule names it.
  await row(billing)
    .getByRole("button", { name: "Remove", exact: true })
    .click();
  await row(billing)
    .getByRole("button", { name: "Yes, remove it", exact: true })
    .click();
  await expect(
    row(billing)
      .getByRole("alert")
      .filter({ hasText: /remove the rule first/ }),
  ).toBeVisible();
  await row(billing)
    .getByRole("button", { name: "Keep it", exact: true })
    .click();

  // Undone from the history.
  const history = section(page, "History");
  const latest = history.getByRole("listitem").first();
  await expect(latest.getByText(`Added a rule: ${rule}`)).toBeVisible();
  await expect(
    history.getByText(`Merged the category ${biling} into ${billing}`),
  ).toBeVisible();
  await latest.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(rules.getByText(rule, { exact: true })).toHaveCount(0);
  await expect(latest.getByText(`Undid: Added a rule: ${rule}`)).toBeVisible();
  await expect(
    history
      .getByRole("listitem")
      .filter({ hasText: `Added a rule: ${rule}` })
      .filter({ hasNotText: "Undid" })
      .getByText("Undone", { exact: true }),
  ).toBeVisible();
  await expectNoOverflow(page, "an app's levels, categories and fields");
});

test("an app whose events named nothing yet says how they name things", async ({
  page,
}) => {
  await open(page, "/app/apps");
  await page.getByRole("link", { name: "Billing worker" }).first().click();
  await page.waitForURL(/\/app\/apps\/[\w-]+$/);
  const summary = section(page, "Schema");
  await expect(
    summary.getByText("0 levels of its own, 0 categories, 0 fields."),
  ).toBeVisible();
  await summary.getByRole("link", { name: "Schema", exact: true }).click();
  await page.waitForURL(/\/schema$/);
  await expectNoOverflow(page, "an app's empty levels, categories and fields");
  await expect(
    page.getByText(
      /Events name levels, categories and fields with the tags statoss\.category and statoss\.level/,
    ),
  ).toBeVisible();
  await expect(section(page, "Categories").getByText("None.")).toBeVisible();
  await expect(section(page, "History").getByText("None yet.")).toBeVisible();
});
