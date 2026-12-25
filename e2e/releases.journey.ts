import { expect, expectNoOverflow, open, OWNER_STATE, test } from "./journeys";

/**
 * Releases, as the seeded owner. The seed's "Billing worker" issues came
 * with worker@1.4.0, and a deploy marker of 1.4.0 sits on its page. Each
 * project resolves its own issue.
 */

test.use({ storageState: OWNER_STATE });

test("a release lists what it brought and links its deploy", async ({
  page,
}) => {
  await open(page, "/app/releases");
  const row = page.locator("tr", { hasText: "worker@1.4.0" });
  await expect(row.getByText("Billing worker")).toBeVisible();
  await row.getByRole("link", { name: "worker@1.4.0" }).click();
  await page.waitForURL(/\/app\/releases\/[\w-]+$/);
  await expectNoOverflow(page, "a release");
  await expect(page.getByText(/Deployed .*, marked on/)).toBeVisible();
  const made = page.locator("section", {
    has: page.getByRole("heading", { name: /New issues/ }),
  });
  await expect(
    made.getByRole("link", { name: /Release me desktop/ }),
  ).toBeVisible();
  // An issue names its release as a link back here, and its app as one.
  await made.getByRole("link", { name: /Release me desktop/ }).click();
  await page.waitForURL(/\/app\/issues\/[\w-]+$/);
  await expect(
    page.getByRole("main").getByRole("link", { name: "Billing worker" }),
  ).toBeVisible();
  await page
    .getByRole("main")
    .getByRole("link", { name: "worker@1.4.0", exact: true })
    .click();
  await page.waitForURL(/\/app\/releases\/[\w-]+$/);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(
    "worker@1.4.0",
  );
});

test("an issue is set to resolve in the next release", async ({
  page,
}, info) => {
  const p = info.project.name;
  await open(page, "/app/issues");
  await page.getByRole("link", { name: new RegExp(`Release me ${p}`) }).click();
  await page.waitForURL(/\/app\/issues\/[\w-]+$/);
  await expect(page.getByText("worker@1.4.0", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Resolve in next release" }).click();
  await expect(
    page.getByText("Resolves when a release after worker@1.4.0 reports in."),
  ).toBeVisible();
  await expect(
    page.getByText("Set to resolve in the next release, after worker@1.4.0"),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Resolve in next release" }),
  ).toHaveCount(0);
});

test("a release's issues show their level, and Cmd+K goes to Releases", async ({
  page,
}) => {
  await open(page, "/app/releases");
  await page
    .locator("tr", { hasText: "worker@1.4.0" })
    .getByRole("link", { name: "worker@1.4.0" })
    .click();
  await page.waitForURL(/\/app\/releases\/[\w-]+$/);
  const made = page.locator("section", {
    has: page.getByRole("heading", { name: /New issues/ }),
  });
  // The level is an image with its name, not a colour alone.
  await expect(made.getByRole("img").first()).toHaveAccessibleName(/\w+/);

  await open(page, "/app/issues");
  await page.keyboard.press("ControlOrMeta+k");
  await page.getByRole("combobox", { name: "Find" }).fill("releas");
  await expect(page.getByRole("option", { name: /Releases/ })).toBeVisible();
  await page.keyboard.press("Enter");
  await page.waitForURL((u) => u.pathname === "/app/releases");
});
