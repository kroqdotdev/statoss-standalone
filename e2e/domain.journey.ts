import { expect, expectNoOverflow, open, OWNER_STATE, test } from "./journeys";

/**
 * A page's own domain, as the seeded owner: saving it makes the page live
 * there. The domains are under .example, so the journey asks this server
 * for them by their Host header, as a proxy in front of it would.
 */

test.use({ storageState: OWNER_STATE });

const SETTINGS = "/app/p3/settings/domain";

test("a domain is live as soon as it is saved, and gone once it is removed", async ({
  page,
  playwright,
}, info) => {
  const base = info.project.use.baseURL!;
  // One name per project, so a run cut short leaves nothing in the other's way.
  const first = `status-${info.project.name}.journey.example`;
  // Neither name is part of the other, so its text on the page is its own.
  const second = `other-${info.project.name}.journey.example`;
  // A visitor on the domain: signed out, and no redirect followed.
  const visitor = await playwright.request.newContext({ baseURL: base });
  const served = async (domain: string) => {
    const res = await visitor.get("/status.json", {
      headers: { host: domain },
    });
    return res.ok() ? ((await res.json()) as { page: { name: string } }) : null;
  };
  /** What Caddy is told when it asks whether to get a certificate. */
  const certificate = async (domain: string) =>
    (await visitor.get(`/api/domains/ask?domain=${domain}`)).status();
  expect(await served(first)).toBeNull();
  expect(await certificate(first)).toBe(404);

  await open(page, SETTINGS);
  const main = page.locator("main");
  const field = main.getByRole("textbox", { name: /^Domain/ });
  await field.fill(first);
  await main.getByRole("button", { name: "Save", exact: true }).click();
  await expect(main.getByRole("button", { name: "Remove" })).toBeVisible();
  // The record to make at the DNS provider names the domain and this server.
  await expect(main).toContainText(`${first} → localhost`);
  await expectNoOverflow(page, "a page's domain, saved");
  expect((await served(first))?.page.name).toBe("Fresh page");
  expect(await certificate(first)).toBe(200);
  // Only the page is there, not the dashboard.
  expect(
    (await visitor.get("/login", { headers: { host: first } })).status(),
  ).toBe(404);

  // Another name takes the first one's place.
  await field.fill(second);
  await main.getByRole("button", { name: "Save", exact: true }).click();
  await expect(main).toContainText(`${second} → localhost`);
  expect((await served(second))?.page.name).toBe("Fresh page");
  expect(await served(first)).toBeNull();
  await page.reload();
  await expect(field).toHaveValue(second);

  // A name is one page's: another page is refused it.
  await open(page, "/app/p1/settings/domain");
  await field.fill(second);
  await main.getByRole("button", { name: "Save", exact: true }).click();
  await expect(main).toContainText("That domain is already on another page.");

  await open(page, SETTINGS);
  await main.getByRole("button", { name: "Remove" }).click();
  await expect(main).toContainText(`Take ${second} off this page?`);
  await main.getByRole("button", { name: /^Yes/ }).click();
  await expect(field).toHaveValue("");
  expect(await served(second)).toBeNull();
  expect(await certificate(second)).toBe(404);
  await visitor.dispose();
});

test("a domain that cannot be one is refused, with the reason", async ({
  page,
}) => {
  await open(page, SETTINGS);
  const main = page.locator("main");
  const field = main.getByRole("textbox", { name: /^Domain/ });
  for (const wrong of ["", "not a domain", "localhost"]) {
    await field.fill(wrong);
    await main.getByRole("button", { name: "Save", exact: true }).click();
    await expect(main.getByRole("alert")).toBeVisible();
    await expect(main.getByRole("button", { name: "Remove" })).toHaveCount(0);
  }
  await expectNoOverflow(page, "a domain that was refused");
});
