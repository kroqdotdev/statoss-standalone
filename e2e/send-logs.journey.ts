import { expect, expectNoOverflow, open, OWNER_STATE, test } from "./journeys";

/**
 * The logs docs and an app's Logs tab. Anyone reads the docs; the seeded
 * owner sets the seed's "Checkout API" up to send logs.
 */

test("a visitor finds the logs docs", async ({ page }) => {
  await open(page, "/docs");
  const nav = page.getByRole("navigation", { name: "Documentation" });
  // On a phone the list is folded behind one button.
  const unfold = nav.getByRole("button", { name: /All pages/ });
  if (await unfold.isVisible()) await unfold.click();
  for (const name of ["API", "Logs", "Send logs"])
    await expect(nav.getByRole("link", { name, exact: true })).toBeVisible();
  const sitemap = await (await page.request.get("/sitemap.xml")).text();
  for (const path of ["/docs/api", "/docs/logs", "/docs/send-logs"])
    expect(sitemap).toContain(path);
});

test.describe("the owner", () => {
  test.use({ storageState: OWNER_STATE });

  test("reads the logs docs", async ({ page }) => {
    await open(page, "/docs/logs");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Logs");
    await expect(page.getByText("1 GiB unless an owner")).toBeVisible();
    // The search terms are on Search language, which Logs links to.
    await page
      .getByRole("link", { name: "Search language", exact: true })
      .first()
      .click();
    await page.waitForURL(/\/docs\/search$/);
    await expect(page.getByRole("cell", { name: "has:key" })).toBeVisible();
    await page.goBack();
    await page.waitForURL(/\/docs\/logs$/);
    await page.getByRole("link", { name: "Send logs" }).first().click();
    await page.waitForURL(/\/docs\/send-logs$/);
    await expectNoOverflow(page, "the Send logs docs");
    await expect(page.getByRole("heading", { name: "Heroku" })).toBeVisible();
    await expect(
      page.getByText(
        /heroku drains:add https:\/\/statoss:<key>@ingest\.[\w.:-]+\/logs\/heroku -a <app>/,
      ),
    ).toBeVisible();
  });

  test("sets an app up to send logs, and copies a snippet", async ({
    page,
    context,
  }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await open(page, "/app/apps");
    await page.getByRole("link", { name: "Checkout API" }).first().click();
    await page.waitForURL(/\/app\/apps\/[\w-]+$/);
    await page.getByRole("link", { name: "Send logs" }).click();
    await page.waitForURL(/\/app\/apps\/[\w-]+\/logs$/);
    await expectNoOverflow(page, "an app's Logs tab");
    await expect(
      page.getByRole("heading", { name: "Send logs from Checkout API" }),
    ).toBeVisible();
    const key = (await page.getByText(/^[0-9a-f]{32}$/).textContent())?.trim();
    expect(key).toMatch(/^[0-9a-f]{32}$/);
    const heroku = `heroku drains:add https://statoss:${key}@ingest.statoss.test/logs/heroku -a <app>`;
    await expect(page.getByText(heroku)).toBeVisible();
    await expect(
      page.getByText(
        `OTEL_EXPORTER_OTLP_LOGS_HEADERS=Authorization=Bearer%20${key}`,
      ),
    ).toBeVisible();
    await page.getByRole("button", { name: "Copy Heroku" }).click();
    await expect(page.getByRole("button", { name: "Copied" })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      heroku,
    );
  });
});
