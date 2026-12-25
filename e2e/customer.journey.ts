import { expect, expectNoOverflow, test } from "./journeys";

/**
 * Someone with a team of their own who does not run the server: every area,
 * but not the server's settings and probers. The other journeys sign in as
 * the seeded owner, who is the server's admin.
 */

test("someone who is not the admin sees every area but the server's, and finds a page by searching", async ({
  page,
}) => {
  const project = test.info().project.name;
  await page.goto("/login");
  await page.getByLabel("Email").fill(`plain-${project}@example.com`);
  await page.getByLabel("Password").fill("teammate-Passw0rd");
  await page.getByRole("button", { name: "Log in" }).click();
  await page.waitForURL((u) => u.pathname === "/app");
  await expect(
    page.getByRole("heading", { level: 1, name: "Now" }),
  ).toBeVisible();
  await expectNoOverflow(page, "Now, for a team with one project");

  // The sidebar; on a phone, the sheet behind the Menu button.
  const menu = page.getByRole("button", { name: "Menu", exact: true });
  const phone = await menu.isVisible();
  if (phone) await menu.click();
  const areas = page.locator('[aria-label="Areas"]:visible');
  // One project, so no list of projects and no word for them: Now, the
  // project's sections, and the team's areas.
  for (const name of [
    "Now",
    "Overview",
    "Issues",
    "Logs",
    "Monitors",
    "Incidents",
    "Status page",
    "Project settings",
    "On-call",
    "Dashboards",
    "Settings",
    "Help",
  ])
    await expect(areas.getByRole("link", { name, exact: true })).toBeVisible();
  for (const name of ["Server", "Probers", "All projects", "New project"])
    await expect(areas.getByRole("link", { name, exact: true })).toHaveCount(0);
  await expect(areas.getByText("Projects", { exact: true })).toHaveCount(0);
  if (phone) {
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "Menu" })).toHaveCount(0);
  }

  // The search box finds the team's page by part of its name.
  await page
    .getByRole("button", { name: /Search or jump to/ })
    .locator("visible=true")
    .first()
    .click();
  const find = page.getByRole("combobox", { name: "Find" });
  await find.fill("plainf");
  // The project and its status page share the name; each says what it is.
  await expect(
    page.getByRole("option", {
      name: new RegExp(`Plainfield ${project}.*Project`),
    }),
  ).toBeVisible();
  await page
    .getByRole("option", {
      name: new RegExp(`Plainfield ${project}.*Status page`),
    })
    .click();
  await page.waitForURL((u) => u.pathname === `/app/pp-${project}`);
  await expect(
    page.getByRole("heading", { level: 1, name: `Plainfield ${project}` }),
  ).toBeVisible();

  // The areas answer; the admin's screens do not.
  for (const path of [
    "/app/issues",
    "/app/logs",
    "/app/explore",
    "/app/dashboards",
    "/app/apps",
    "/app/on-call",
  ]) {
    const res = await page.goto(path);
    expect(res?.status(), path).toBe(200);
  }
  for (const path of ["/app/server", "/app/probers"]) {
    const res = await page.goto(path);
    expect(res?.status(), path).toBe(404);
  }
});

test("a team with one project has no way to remove it, and makes a second one from its settings", async ({
  page,
}) => {
  const project = test.info().project.name;
  await page.goto("/login");
  await page.getByLabel("Email").fill(`plain-${project}@example.com`);
  await page.getByLabel("Password").fill("teammate-Passw0rd");
  await page.getByRole("button", { name: "Log in" }).click();
  await page.waitForURL((u) => u.pathname === "/app");
  const menu = page.getByRole("button", { name: "Menu", exact: true });
  if (await menu.isVisible()) await menu.click();
  await page
    .locator('[aria-label="Areas"]:visible')
    .getByRole("link", { name: "Project settings" })
    .click();
  await page.waitForURL(/\/app\/projects\/[\w-]+\/settings$/);
  // Its only project cannot be removed; a second one is made from here.
  await expect(
    page.getByRole("heading", { name: "Remove project" }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("main").getByRole("link", { name: "New project" }),
  ).toHaveAttribute("href", "/app/new");
  await expectNoOverflow(page, "Project settings, one project");
});
