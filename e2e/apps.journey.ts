import {
  expect,
  expectNoOverflow,
  open,
  OWNER_STATE,
  showFilters,
  test,
} from "./journeys";

/**
 * Apps and the rail, as the seeded owner: an app is made and set up, its
 * keys change, the filter bar carries its choice from one area to the next,
 * and Cmd+K finds the app by name and by DSN. Each project makes its own
 * app, so the phone run does not meet the desktop run's.
 */

test.use({ storageState: OWNER_STATE });

test("the areas and the apps list fit the screen", async ({ page }) => {
  for (const path of [
    "/app/issues",
    "/app/explore",
    "/app/dashboards",
    "/app/apps",
    "/app/apps/new",
  ])
    await open(page, path);
});

test("an app is made, set up, and its keys and star change", async ({
  page,
}, info) => {
  const name = `Checkout ${info.project.name}`;
  // Revoking from a row's menu asks with the browser's own dialog.
  page.on("dialog", (d) => d.accept());
  await open(page, "/app/apps/new");
  await page.getByLabel("Name").fill(name);
  await page.getByText("Node.js", { exact: true }).click();
  await page.getByRole("button", { name: "Create app" }).click();
  await page.waitForURL(/\/app\/apps\/[\w-]+\/setup$/);
  await expectNoOverflow(page, "an app's setup");
  await expect(
    page.getByRole("heading", { name: `Set up ${name}` }),
  ).toBeVisible();
  await expect(page.getByText("npm install @statoss/sdk")).toBeVisible();
  const snippet = await page.locator("pre").first().textContent();
  expect(snippet).toMatch(
    /dsn: "https:\/\/[0-9a-f]{32}@ingest\.statoss\.test\/\d+"/,
  );
  await expect(page.getByText("Waiting for the first error.")).toBeVisible();

  await page.getByRole("link", { name: "View a sample error" }).click();
  await page.waitForURL(/\/sample$/);
  await expectNoOverflow(page, "the sample error");
  await expect(page.getByText("A sample, not a real event.")).toBeVisible();
  await expect(page.getByText("app/checkout/route.ts").first()).toBeVisible();

  await page.getByRole("link", { name: "Back to setup" }).click();
  await page.waitForURL(/\/setup$/);
  // The app's own Overview tab; the sidebar has the project's too.
  await page
    .getByRole("navigation", { name: /sections$/ })
    .getByRole("link", { name: "Overview" })
    .click();
  await page.waitForURL(/\/app\/apps\/[\w-]+$/);
  await expectNoOverflow(page, "an app's page");

  await page.getByRole("textbox", { name: "Label" }).fill("CI");
  await page.getByRole("button", { name: "Add key" }).click();
  await expect(page.getByText("Key added.")).toBeVisible();
  await page.getByRole("button", { name: "More for CI" }).click();
  await page.getByRole("menuitem", { name: "Revoke" }).click();
  await expect(page.getByText("Revoked", { exact: true })).toBeVisible();

  // Starring sits in the row's menu, and the star shows beside the name.
  await open(page, "/app/apps");
  const row = page.locator("tr", { hasText: name });
  await row.getByRole("button", { name: `More for ${name}` }).click();
  await page.getByRole("menuitem", { name: "Star" }).click();
  await expect(row.locator("[aria-label=Starred]")).toBeVisible();
  await row.getByRole("button", { name: `More for ${name}` }).click();
  await expect(page.getByRole("menuitem", { name: "Unstar" })).toBeVisible();
  await page.keyboard.press("Escape");
});

test("a pick of apps lives in the address, with every project and inside one, and follows a project's tabs", async ({
  page,
}, info) => {
  const name = `Billing ${info.project.name}`;
  await open(page, "/app/apps/new");
  await page.getByLabel("Name").fill(name);
  await page.getByRole("button", { name: "Create app" }).click();
  await page.waitForURL(/\/setup$/);
  const appId = page.url().split("/").at(-2);

  // With every project: the list has each app under its project, and a
  // pick stays with every project, in the address.
  await open(page, "/app/issues");
  await expect(
    page.getByRole("navigation", { name: "Issue status" }),
  ).toBeVisible();
  // On a phone the range is behind "Filters".
  await showFilters(page);
  await page.getByRole("radio", { name: "24h" }).click();
  await page.waitForURL(/range=24h/);
  await page.getByRole("button", { name: "All apps" }).click();
  await expect(
    page.getByRole("checkbox", { name: "Checkout API" }),
  ).toBeVisible();
  await page.getByRole("button", { name: `Only ${name}` }).click();
  await page.waitForURL(new RegExp(`/app/issues\\?.*apps=${appId}`));
  await expect(
    page.getByRole("button", { name: new RegExp(`^${name}`) }),
  ).toBeVisible();
  // The one app picked has sent nothing, though others have.
  await expect(
    page.getByRole("heading", { name: "No errors yet" }),
  ).toBeVisible();

  // Inside a project with two apps: the list offers only its apps.
  await open(page, "/app/projects");
  await page
    .getByRole("main")
    .getByRole("link", { name: "Northwind", exact: true })
    .click();
  await page.waitForURL(/\/app\/projects\/[\w-]+$/);
  const project = new URL(page.url()).pathname;
  await open(page, `${project}/issues`);
  await page.getByRole("button", { name: "All apps" }).click();
  await expect(
    page.getByRole("checkbox", { name: "Billing worker" }),
  ).toBeVisible();
  await expect(page.getByRole("checkbox", { name })).toHaveCount(0);
  await page.getByRole("checkbox", { name: "Billing worker" }).check();
  await page.waitForURL(/apps=[\w-]+/);
  const bar = page.getByRole("button", { name: /^Billing worker/ });
  await expect(bar).toBeVisible();
  // The list stays open after a pick; Escape closes it and puts focus back
  // on its button.
  await expect(
    page.getByRole("checkbox", { name: "Billing worker" }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(
    page.getByRole("checkbox", { name: "Billing worker" }),
  ).toHaveCount(0);
  await expect(bar).toBeFocused();

  // An app's name in the list shows it alone, in one click, and closes
  // the list: from one app to the other without unticking the first.
  await bar.click();
  await page.getByRole("button", { name: "Only Checkout API" }).click();
  const one = page.getByRole("button", { name: /^Checkout API/ });
  await expect(one).toBeVisible();
  await expect(
    page.getByRole("checkbox", { name: "Billing worker" }),
  ).toHaveCount(0);
  // Every row left is that app's, and says so with its name.
  const rows = page.locator("tbody tr");
  await expect(rows.first()).toBeVisible();
  await expect(rows.filter({ hasNotText: "Checkout API" })).toHaveCount(0);

  // The pick goes with the project's tabs; the range is kept for every
  // screen.
  await page
    .getByRole("navigation", { name: "Issues sections" })
    .getByRole("link", { name: "Events" })
    .click();
  await page.waitForURL(new RegExp(`${project}/explore\\?apps=`));
  await expect(one).toBeVisible();
  await showFilters(page);
  await expect(page.getByRole("radio", { name: "24h" })).toHaveAttribute(
    "aria-checked",
    "true",
  );
  await expect(
    page
      .getByRole("navigation", { name: "Issues sections" })
      .getByRole("link", { name: "Events" }),
  ).toHaveAttribute("aria-current", "page");

  // With every project again nothing is picked: the pick was the
  // address's, and is kept nowhere.
  await open(page, "/app/issues");
  await expect(page.getByRole("button", { name: "All apps" })).toBeVisible();
  // Back to the usual range, so the next run starts clean.
  await showFilters(page);
  await page.getByRole("radio", { name: "14d" }).click();
  await page.waitForURL((u) => !u.search.includes("range=24h"));
});

test("Cmd+K finds an app by name and by its DSN", async ({ page }, info) => {
  const name = `Search ${info.project.name}`;
  await open(page, "/app/apps/new");
  await page.getByLabel("Name").fill(name);
  await page.getByRole("button", { name: "Create app" }).click();
  await page.waitForURL(/\/setup$/);
  const appId = page.url().split("/").at(-2);
  const dsn = (await page.locator("pre").first().textContent())?.match(
    /https:\/\/[0-9a-f]{32}@[^"]+/,
  )?.[0];
  expect(dsn).toBeTruthy();

  await open(page, "/app");
  await page.keyboard.press("ControlOrMeta+k");
  const box = page.getByRole("combobox", { name: "Find" });
  await expect(box).toBeFocused();
  await box.fill(name);
  // The app made its own project of the same name: both are found, each
  // saying what it is, the project first.
  await expect(
    page.getByRole("option", { name: new RegExp(`${name}.*Project`) }),
  ).toBeVisible();
  await page
    .getByRole("option", { name: new RegExp(`${name}.*App in ${name}`) })
    .click();
  await page.waitForURL(new RegExp(`/app/apps/${appId}$`));

  await page.keyboard.press("ControlOrMeta+k");
  await page.getByRole("combobox", { name: "Find" }).fill(dsn!);
  await expect(
    page.getByRole("option", { name: /The app this DSN belongs to/ }),
  ).toBeVisible();
  await page.keyboard.press("Enter");
  await page.waitForURL(new RegExp(`/app/apps/${appId}$`));

  await page.keyboard.press("ControlOrMeta+k");
  await expect(page.getByRole("combobox", { name: "Find" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("combobox", { name: "Find" })).toHaveCount(0);
});

test("a key is limited to some websites and an app to a share of the month", async ({
  page,
}, info) => {
  const name = `Protected ${info.project.name}`;
  await open(page, "/app/apps/new");
  await page.getByLabel("Name").fill(name);
  await page.getByRole("button", { name: "Create app" }).click();
  await page.waitForURL(/\/setup$/);
  const appId = page.url().split("/").at(-2);

  // A new key allows any website at the most.
  await open(page, `/app/apps/${appId}`);
  await expect(page.getByText("Any website, 1,200 a minute")).toBeVisible();

  await open(page, `/app/apps/${appId}/settings`);
  await expect(
    page.getByRole("heading", { name: "Keys", exact: true }),
  ).toBeVisible();
  await page
    .getByLabel("Allowed websites")
    .fill("Example.com\nhttps://*.example.com/app");
  await page.getByLabel("Events a minute").fill("300");
  await page.getByRole("button", { name: "Save" }).nth(1).click();
  await expect(page.getByText("Saved.").first()).toBeVisible();
  // The box shows the list as it was kept: cleaned, once each.
  await expect(page.getByLabel("Allowed websites")).toHaveValue(
    "example.com\n*.example.com",
  );
  await expectNoOverflow(page, "an app's settings with a limited key");

  // The share of the team's month: half unless set.
  const share = page.getByLabel("Share of the team's monthly errors");
  await expect(share).toHaveValue("50");
  await share.fill("25");
  await page.getByRole("button", { name: "Save" }).nth(2).click();
  await expect(page.getByText("Saved.").nth(1)).toBeVisible();
  // A website that is not one is refused, with the field kept.
  await page.getByLabel("Allowed websites").fill("not a site!");
  await page.getByRole("button", { name: "Save" }).nth(1).click();
  await expect(page.getByText(/is not a website/)).toBeVisible();
  // So is a wildcard for every site under a public suffix.
  await page.getByLabel("Allowed websites").fill("*.co.uk");
  await page.getByRole("button", { name: "Save" }).nth(1).click();
  await expect(
    page.getByText(/would allow every site under co\.uk/),
  ).toBeVisible();

  await open(page, `/app/apps/${appId}`);
  await expect(
    page.getByText("example.com, *.example.com, 300 a minute"),
  ).toBeVisible();
});

test("the sidebar goes from scope to scope and section to section", async ({
  page,
}) => {
  await open(page, "/app");
  // The sidebar on a wide screen; on a phone it is a sheet behind the
  // Menu button, which closes once a new page opens.
  const areas = () => page.locator('[aria-label="Areas"]:visible');
  const menu = page.getByRole("button", { name: "Menu", exact: true });
  const reveal = async () => {
    if (!(await menu.isVisible())) return;
    // A new page closes the sheet; wait for that before opening it again.
    await expect(page.getByRole("dialog", { name: "Menu" })).toHaveCount(0);
    await menu.click();
  };
  const go = async (
    link: string | RegExp,
    path: RegExp,
    current: string | RegExp,
    mark: "page" | "true" = "page",
  ) => {
    await reveal();
    await areas().getByRole("link", { name: link, exact: true }).click();
    await page.waitForURL((u) => path.test(u.pathname));
    await reveal();
    await expect(
      areas().getByRole("link", { name: current, exact: true }),
    ).toHaveAttribute("aria-current", mark);
    await page.keyboard.press("Escape");
  };
  // Every project: the lists that hold all of them.
  await go("All projects", /^\/app\/projects$/, "All projects", "true");
  await go("Issues", /^\/app\/issues$/, "Issues");
  await go("Logs", /^\/app\/logs$/, "Logs");
  // A project: its row in the list, then its sections in the same place.
  await go(/^Northwind, /, /^\/app\/projects\/[\w-]+$/, /^Northwind, /, "true");
  await go("Issues", /^\/app\/projects\/[\w-]+\/issues$/, "Issues");
  await go("Logs", /^\/app\/projects\/[\w-]+\/logs$/, "Logs");
  // With three status pages, Monitors lists them to pick from.
  await go("Monitors", /^\/app\/projects\/[\w-]+\/monitors$/, "Monitors");
  await expect(
    page.getByRole("main").getByRole("link", { name: "Northwind Internal" }),
  ).toBeVisible();
  await go(
    "Project settings",
    /^\/app\/projects\/[\w-]+\/settings$/,
    "Project settings",
  );
  // The team's own screens keep the project's sections showing, none of
  // them marked.
  await go("Dashboards", /^\/app\/dashboards$/, "Dashboards");
  await reveal();
  await expect(
    areas().getByRole("link", { name: "Project settings", exact: true }),
  ).toBeVisible();
  await expect(areas().locator('[aria-current="page"]')).toHaveCount(1);
  await page.keyboard.press("Escape");
  await go("Settings", /^\/app\/account$/, "Settings");
  await go("Now", /^\/app$/, "Now");
});
