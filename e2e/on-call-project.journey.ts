import { expect, expectNoOverflow, open, OWNER_STATE, test } from "./journeys";

/**
 * On-call for a project with no status page, as the seeded owner. The
 * seed's long-named app is in a project of its own, on no page: its rules
 * open alerts on the project's on-call, made with the first rule saved.
 * Both runs add a rule; the second finds the on-call the first made.
 */

test.use({ storageState: OWNER_STATE });

const NAME =
  "Warehouse label printing and parcel hand-over service of the northern depots hub";

test("an app in a project with no status page gets an issue alert rule, shown in On-call under the project", async ({
  page,
}, info) => {
  const p = info.project.name;
  await open(page, "/app/apps");
  // The app's own link: the project of its name is linked too.
  await page
    .getByRole("main")
    .locator('a[href^="/app/apps/"]')
    .filter({ hasText: NAME })
    .first()
    .click();
  await page.waitForURL(/\/app\/apps\/[\w-]+$/);
  // The rail says where its alerts go: the project's on-call.
  await expect(
    page.getByRole("link", { name: `On-call for ${NAME}` }),
  ).toBeVisible();
  await page
    .locator("header")
    .getByRole("link", { name: "Alert rules" })
    .click();
  await page.waitForURL(/\/app\/apps\/[\w-]+\/alerts$/);
  await page.getByRole("link", { name: "New alert rule" }).first().click();
  await page.waitForURL(/\/alerts\/new$/);
  await expectNoOverflow(page, "a new alert rule for an app on no page");
  // No "Add a page first": the project's on-call is picked.
  await expect(page.getByText("Add a page first")).toHaveCount(0);
  await expect(
    page
      .getByRole("combobox", { name: "Opens alerts on" })
      .locator("option:checked"),
  ).toHaveText(`On-call for ${NAME}`);
  await page.getByLabel("Name", { exact: true }).fill(`Printer ${p}`);
  await page.getByRole("button", { name: "Create alert rule" }).click();
  await page.waitForURL(/\/app\/apps\/[\w-]+\/alerts$/);
  const row = page.locator("li", { hasText: `Printer ${p}` });
  await expect(row).toContainText(`On-call for ${NAME}.`);

  // On-call lists the rule's source under the project.
  await open(page, "/app/on-call/sources");
  await expectNoOverflow(page, "On-call's sources");
  const source = page.locator("li", {
    has: page.getByRole("link", { name: `Printer ${p}`, exact: true }),
  });
  await expect(source).toContainText(NAME);
  // The filter lists the project as a project, never its on-call as a page.
  await open(page, "/app/on-call");
  const pick = page.getByLabel("Project", { exact: true });
  await expect(pick.locator("option", { hasText: NAME })).toHaveText(NAME);
  await pick.selectOption({ label: NAME });
  await page.waitForURL(/project=[\w-]+/);
  await expect(pick).toHaveValue(/^project:/);
  await expect(page.getByText("Nothing open.")).toBeVisible();
});
