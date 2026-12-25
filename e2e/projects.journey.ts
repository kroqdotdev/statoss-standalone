import { expect, expectNoOverflow, open, OWNER_STATE, test } from "./journeys";

/**
 * What a project ties together, as the seeded owner. Northwind holds three
 * status pages and two apps; its page had a deploy marked (v1.8.2) a few
 * minutes before Checkout went down, and its apps' releases came with one
 * deploy. The journeys run with a ClickHouse that does not answer, so
 * counts read "?" and what SQLite holds still shows.
 */

test.use({ storageState: OWNER_STATE });

/** Northwind's own address, from the list of projects. */
async function northwind(page: import("@playwright/test").Page) {
  await open(page, "/app/projects");
  await page
    .getByRole("main")
    .getByRole("link", { name: "Northwind", exact: true })
    .click();
  await page.waitForURL(/\/app\/projects\/[\w-]+$/);
  return new URL(page.url()).pathname;
}

test("releases lists a project's deploys: its apps' releases as one, and a status page's markers", async ({
  page,
}) => {
  const project = await northwind(page);
  await open(page, `${project}/releases`);
  // The two apps' releases of one deploy share a row.
  const shipped = page.locator("tbody", {
    has: page.getByRole("link", { name: "worker@1.4.0", exact: true }),
  });
  await expect(
    shipped.getByRole("link", { name: "api@2.3.1", exact: true }),
  ).toBeVisible();
  await expect(shipped).toContainText("Billing worker");
  await expect(shipped).toContainText("Checkout API");
  // A marker on the status page that names no release is a deploy too.
  const marked = page.locator("tbody", { hasText: "v1.8.2" });
  await expect(marked).toContainText("Northwind");
  await expect(marked.getByRole("link", { name: "worker@1.4.0" })).toHaveCount(
    0,
  );
  // A release's page says what shipped with it.
  await shipped
    .getByRole("link", { name: "worker@1.4.0", exact: true })
    .click();
  await page.waitForURL(/\/app\/releases\/[\w-]+$/);
  await expectNoOverflow(page, "a release with its deploy");
  await expect(
    page.getByRole("heading", { name: "Deployed with" }),
  ).toBeVisible();
  await expect(
    page.getByRole("main").getByRole("link", { name: "api@2.3.1" }),
  ).toBeVisible();
});

test("an incident says what happened around it in its project", async ({
  page,
}) => {
  await open(page, "/app/p1/incidents/i1");
  const around = page.locator("section", {
    has: page.getByRole("heading", { name: "Around this time" }),
  });
  await expect(around).toContainText("In Northwind");
  // The deploy marked on the page a few minutes before it started.
  await expect(around).toContainText(
    /Deployed v1\.8\.2, \d+ min before it started/,
  );
  await expect(around.getByRole("link", { name: "v1.8.2" })).toHaveAttribute(
    "href",
    /\/app\/projects\/[\w-]+\/releases$/,
  );
  // The events are ClickHouse's; the link to them stands either way, with
  // the window in it.
  await expect(
    around.getByRole("link", { name: /events/ }).first(),
  ).toHaveAttribute(
    "href",
    /\/app\/projects\/[\w-]+\/explore\?from=\d+&to=\d+/,
  );
  // An incident on a page whose project has no app has no such part.
  await open(page, "/app/p3");
  await expect(
    page.getByRole("heading", { name: "Around this time" }),
  ).toHaveCount(0);
});

test("On-call filters by project, and a page of it can still be picked", async ({
  page,
}) => {
  await open(page, "/app/on-call");
  const pick = page.getByLabel("Project", { exact: true });
  await expect(pick).toHaveValue("");
  await expect(pick.locator("option").first()).toHaveText("All projects");
  // A project, by its name; the other journeys open and resolve alerts,
  // so what is listed is theirs to say: here, that the filter is in force.
  await pick.selectOption({ label: "Northwind" });
  await page.waitForURL(/project=[\w-]+/);
  await expect(pick).toHaveValue(/^project:/);
  // Its pages sit under it in the list, each picked by its own value.
  // Northwind Partners has no monitor and no alert source: nothing open.
  await pick.selectOption("page:p4");
  await page.waitForURL(/page=p4/);
  await expect(page.getByText("Nothing open.")).toBeVisible();
  // The older address of a page's alerts still works, and shows as that
  // page picked.
  await open(page, "/app/on-call?page=p2");
  await expect(pick).toHaveValue("page:p2");
  // A project that is not the team's filters nothing.
  await open(page, "/app/on-call?project=not-a-project");
  await expect(pick).toHaveValue("");
});

test("Cmd+K opens the lists of the project the sidebar shows", async ({
  page,
}) => {
  const project = await northwind(page);
  await page.keyboard.press("ControlOrMeta+k");
  const find = page.getByRole("combobox", { name: "Find" });
  await find.fill("Issues");
  await page
    .getByRole("option", { name: /^Issues.*Northwind/ })
    .first()
    .click();
  await page.waitForURL((u) => u.pathname === `${project}/issues`);
  // With every project, the same entry opens the list of all of them.
  await open(page, "/app/projects");
  await page.keyboard.press("ControlOrMeta+k");
  await page.getByRole("combobox", { name: "Find" }).fill("Issues");
  await page
    .getByRole("option", { name: /^Issues/ })
    .first()
    .click();
  await page.waitForURL((u) => u.pathname === "/app/issues");
});

test("with no project shown last, the sidebar opens on the one in trouble", async ({
  page,
  context,
}, info) => {
  // On a phone the sidebar is a sheet that is not drawn until it is opened.
  test.skip(info.project.name === "phone");
  await context.clearCookies({ name: "statoss-scope" });
  await open(page, "/app");
  // Northwind's Checkout is down; the projects before it by name are not.
  await expect(
    page.locator('nav[aria-label="Areas"] [role="group"]').first(),
  ).toHaveAttribute("aria-label", "Northwind");
});

test("moving a project's last app away lands on the project it went to", async ({
  page,
}, info) => {
  const name = `Mover ${info.project.name}`;
  // An app in a project of its own.
  await open(page, "/app/apps/new");
  const form = page.getByRole("main");
  // A new project of its own is the form's first choice.
  await form.getByLabel("Name", { exact: true }).fill(name);
  await page.getByRole("button", { name: "Create app" }).click();
  // The app's own address, not the form's.
  await page.waitForURL(
    (u) =>
      /^\/app\/apps\/[\w-]+/.test(u.pathname) &&
      !u.pathname.startsWith("/app/apps/new"),
  );
  const appPath = new URL(page.url()).pathname.split("/").slice(0, 4).join("/");
  const target = await northwind(page);
  // Its project's settings move it to Northwind; the emptied project goes.
  await open(page, "/app/projects");
  await page
    .getByRole("main")
    .getByRole("link", { name, exact: true })
    .first()
    .click();
  await page.waitForURL(/\/app\/projects\/[\w-]+$/);
  await open(page, `${new URL(page.url()).pathname}/settings`);
  await page.getByLabel(`Move ${name} to`).selectOption({ label: "Northwind" });
  await page.getByRole("button", { name: "Move" }).click();
  await page.waitForURL((u) => u.pathname === target);
  await expect(
    page.getByRole("heading", { level: 1, name: "Northwind" }),
  ).toBeVisible();
  // Away again, so Northwind keeps its seeded apps.
  await open(page, `${appPath}/settings`);
  await page.getByRole("button", { name: `Remove ${name}` }).click();
  await page.getByRole("button", { name: /^Yes/ }).click();
  await page.waitForURL((u) => !u.pathname.startsWith(appPath));
});
