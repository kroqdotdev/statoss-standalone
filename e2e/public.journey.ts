import { expect, expectNoOverflow, mailedLink, open, test } from "./journeys";

/** What a visitor does on a status page, the docs and the sign-in pages. */

test("the docs and the sign-in pages fit the screen", async ({ page }) => {
  await open(page, "/docs");
  const nav = page.getByRole("navigation", { name: "Documentation" });
  // Read as they are: on a phone the list is folded behind a button.
  const docs = await nav
    .locator("a[href]")
    .evaluateAll((links) => links.map((a) => a.getAttribute("href") ?? ""));
  expect(docs.length).toBeGreaterThan(15);
  expect(docs).toContain("/docs/probers");
  for (const path of [
    ...docs,
    "/login",
    "/signup",
    "/forgot-password",
    "/nope-not-here",
  ])
    await open(page, path);
  await expect(page.getByRole("heading", { level: 1 })).toContainText(
    "Nothing at this address",
  );
});

test("the server's address leads to log in, and sign-up takes invited people only", async ({
  page,
}) => {
  await page.goto("/");
  await page.waitForURL((u) => u.pathname === "/login");
  await expect(page.getByRole("button", { name: "Log in" })).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Create an account" }),
  ).toHaveCount(0);
  await open(page, "/signup");
  await expect(page.locator("body")).toContainText(
    "This server takes new accounts by invitation only.",
  );
  await expect(page.getByLabel("Password")).toHaveCount(0);
  // The form is not the only way in: the API refuses as well.
  const res = await page.request.post("/api/auth/sign-up/email", {
    headers: { origin: new URL(page.url()).origin },
    data: {
      name: "Stranger",
      email: `stranger-${test.info().project.name}@example.com`,
      password: "stranger-Passw0rd",
    },
  });
  expect(res.status()).toBe(403);
});

test("a status page in trouble reads in order", async ({ page }) => {
  await open(page, "/s/northwind");
  await expect(page.getByRole("heading", { level: 1 })).toContainText(
    "Northwind is down",
  );
  // A line per region under the headline, with what is down from it.
  const regions = page.getByRole("region", { name: "Regions" });
  await expect(regions).toContainText("Europe");
  await expect(regions).toContainText("North America");
  await expect(regions).toContainText("Checkout down for");
  // The incident someone wrote on comes first; the folded automatic ones
  // and the maintenance window follow.
  const cards = page.locator('[aria-label="Current incidents"] > article');
  await expect(cards.first()).toContainText("Checkout is down");
  await expect(cards.first()).toContainText("Identified");
  // The budget sentence lives at the foot, not under the headline.
  await expect(page.locator("footer")).toContainText("downtime budget");
  await expect(page.locator("header")).not.toContainText("downtime budget");
  // The monitor named by the incident links to its card.
  const link = page.getByRole("link", { name: "Incident open" }).first();
  await expect(link).toHaveAttribute("href", /#incident-/);
  // The past post-mortem is set as headings and paragraphs.
  await expect(page.locator('[aria-label="Past incidents"]')).toContainText(
    "What we are changing",
  );
  // A row takes the state the incident gives it, and a window its own words.
  const row = (name: string) =>
    page.locator("section", {
      has: page.getByRole("heading", { name, exact: true }),
    });
  await expect(row("Mobile app").last()).toContainText("Partial outage for");
  await expect(row("TLS certificate").last()).toContainText(
    "Under maintenance until",
  );
  // A component draws the states it was in.
  await expect(
    page.getByRole("img", { name: /States of Mobile app/ }),
  ).toBeVisible();
  for (const range of ["7d", "30d", "90d"])
    await open(page, `/s/northwind?range=${range}`);
});

test("a bar opens a drawer with its checks", async ({ page }) => {
  await open(page, "/s/northwind");
  const strip = page.getByRole("img", { name: /Checks for Checkout/ }).first();
  const box = await strip.boundingBox();
  if (!box) throw new Error("no strip");
  // The newest bar, at the right end.
  await strip.click({ position: { x: box.width - 8, y: box.height / 2 } });
  const drawer = page.getByRole("dialog");
  await expect(drawer).toBeVisible();
  await expect(drawer).toContainText(/failed|passed/);
  // The incident open over this bar, linked to its page.
  await expect(
    drawer.getByRole("link", { name: "Checkout is down" }),
  ).toHaveAttribute("href", /\/s\/northwind\/incidents\/i1$/);
  await expectNoOverflow(page, "the drawer");
  await drawer.getByRole("button", { name: "Close" }).click();
  await expect(drawer).toBeHidden();
});

test("a strip gives its median and spread, and a check where its time went", async ({
  page,
}) => {
  await open(page, "/s/northwind");
  const section = page.locator("section", { hasText: "API" }).filter({
    has: page.getByRole("img", { name: /Checks for API/ }),
  });
  await expect(section.first()).toContainText(/median [\d,]+ ms from Helsinki/);
  await expect(section.first()).toContainText(/95% under [\d,]+ ms/);
  const strip = page.getByRole("img", { name: /Checks for API/ }).first();
  const box = await strip.boundingBox();
  if (!box) throw new Error("no strip");
  await strip.click({ position: { x: box.width - 8, y: box.height / 2 } });
  const drawer = page.getByRole("dialog");
  await expect(drawer).toContainText("Median response");
  await expect(drawer).toContainText(
    /DNS \d+ ms, connect \d+ ms, TLS \d+ ms, first byte \d+ ms/,
  );
  await drawer.getByRole("button", { name: "Close" }).click();
});

test("subscribing asks for an address and lands on the box", async ({
  page,
}) => {
  await open(page, "/s/northwind");
  const visitor = `visitor-${test.info().project.name}@example.com`;
  await page.locator("#subscribe-email").fill(visitor);
  await page.getByRole("button", { name: "Subscribe" }).click();
  await page.waitForURL(/subscribe=sent/);
  await expect(page.locator("#updates")).toContainText("Check your inbox");
  // The mail has the link. It is on the page's own address, which is not
  // served here, so it is opened under /s/.
  const link = new URL(
    await mailedLink(visitor, /^Confirm updates from Northwind/, "/confirm"),
  );
  await open(page, `/s/northwind/confirm${link.search}`);
  await expect(page.locator("main")).toContainText(
    `${visitor} will get an email`,
  );
  await page.getByRole("button", { name: "Confirm" }).click();
  await page.waitForURL(/subscribe=confirmed/);
  // A mistyped address keeps the form.
  await page.goto("/s/northwind?subscribe=address#updates");
  await expect(page.locator("#updates")).toContainText("Enter a full address");
  await expect(page.locator("#subscribe-email")).toBeVisible();
  // One the server would refuse is stopped in the browser, as typed.
  await page.locator("#subscribe-email").fill("visitor@example");
  await page.getByRole("button", { name: "Subscribe" }).click();
  await expect(page).toHaveURL(/subscribe=address/);
  await expect(page.locator("#subscribe-email")).toHaveValue("visitor@example");
  expect(
    await page
      .locator("#subscribe-email")
      .evaluate((el: HTMLInputElement) => el.validationMessage),
  ).toBe("Enter a full address, like you@example.com.");
});

test("the confirm link asks before it subscribes anyone", async ({ page }) => {
  await open(page, "/s/northwind/confirm?token=tok-confirm");
  await expect(page.locator("h1")).toHaveText("Get updates from Northwind?");
  await expect(page.locator("main")).toContainText(
    "new-reader@example.com will get an email",
  );
  await page.getByRole("button", { name: "Confirm" }).click();
  await page.waitForURL(/subscribe=confirmed/);
});

test("the top of the page offers updates and support", async ({ page }) => {
  await open(page, "/s/northwind");
  const header = page.locator("main > header");
  await expect(header).toContainText("Updated");
  const updates = page.getByRole("link", { name: "Get updates" });
  await expect(updates).toHaveAttribute("href", "#updates");
  await expect(
    page.getByRole("link", { name: "Contact support" }),
  ).toHaveAttribute("href", "https://northwind.example/support");
  // The rest of the page is named next to the incident that set the headline.
  await expect(header).toContainText("Checkout is down, open for");
  await expect(header).toContainText(
    /other \d+ monitors? (is|are) responding|slowly/,
  );
  await expect(page.locator("#updates")).toContainText("RSS");
});

test("an incident has a page of its own, and older ones are in the history", async ({
  page,
}) => {
  await open(page, "/s/northwind");
  // Only the last week on the page itself.
  const past = page.locator('[aria-label="Past incidents"]');
  await expect(past).toContainText("API timeouts");
  await expect(past).not.toContainText("Dashboard sign-in errors");
  await page
    .locator('[aria-label="Current incidents"]')
    .getByRole("link", { name: "Checkout is down" })
    .click();
  await page.waitForURL(/\/s\/northwind\/incidents\/i1$/);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(
    "Checkout is down",
  );
  await expect(page.locator("main")).toContainText("Identified. Major outage.");
  await expectNoOverflow(page, "the incident page");
  await page.getByRole("link", { name: "Incident history" }).click();
  await page.waitForURL(/\/s\/northwind\/history$/);
  await expect(page.locator("main")).toContainText("Dashboard sign-in errors");
  await expect(page.locator("main")).not.toContainText("Checkout is down");
  await expectNoOverflow(page, "the history");
  // Another page's incident, or none, is not found here.
  const other = await page.request.get("/s/fresh-page/incidents/i1");
  expect(other.status()).toBe(404);
  // The feed points each entry at its page.
  const rss = await (await page.request.get("/s/northwind/feed.xml")).text();
  expect(rss).toMatch(/<link>[^<]*\/incidents\/i1<\/link>/);
});

test("a locked page keeps its incidents behind the password", async ({
  page,
}) => {
  await open(page, "/s/northwind-internal/incidents/i1");
  await expect(page.getByLabel("Password")).toBeVisible();
  await expect(page).toHaveTitle("Northwind Internal status");
  await open(page, "/s/northwind-internal/history");
  await expect(page.getByLabel("Password")).toBeVisible();
  // Unlocking lands where the visitor was going.
  await page.getByLabel("Password").fill("letmein");
  await page.getByRole("button", { name: "Open the page" }).click();
  await page.waitForURL(/\/s\/northwind-internal\/history$/);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(
    "Incident history",
  );
});

test("a locked page opens with its password", async ({ page }) => {
  await open(page, "/s/northwind-internal");
  await expect(page.getByLabel("Password")).toBeVisible();
  await page.getByLabel("Password").fill("wrong");
  await page.getByRole("button", { name: "Open the page" }).click();
  await expect(page.locator("main")).toContainText(/not right|wrong/i);
  await page.getByLabel("Password").fill("letmein");
  await page.getByRole("button", { name: "Open the page" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toContainText(
    "Northwind Internal",
  );
  await expectNoOverflow(page, "the unlocked page");
  // It opens on the owner's range, and its bare address is that range.
  const ranges = page.getByRole("navigation", { name: "Time range" });
  await expect(ranges.locator('[aria-current="page"]')).toHaveText("7 days");
  await expect(ranges.getByRole("link", { name: "7 days" })).toHaveAttribute(
    "href",
    "/s/northwind-internal",
  );
  await expect(ranges.getByRole("link", { name: "24 hours" })).toHaveAttribute(
    "href",
    "/s/northwind-internal?range=24h",
  );
  // Its owner took "Powered by StatOSS" off; another page keeps it.
  await expect(page.locator("footer")).not.toContainText("Powered by");
  await open(page, "/s/northwind");
  await expect(page.locator("footer")).toContainText("Powered by StatOSS");
});

test("a private page asks for an address, and its link opens the page", async ({
  page,
}) => {
  const viewer = "viewer@example.com";
  await open(page, "/s/northwind-partners");
  const address = page.getByLabel("Email", { exact: true });
  await expect(address).toBeVisible();
  await expectNoOverflow(page, "the private page's sign-in");
  expect(
    (await page.request.get("/s/northwind-partners/status.json")).status(),
  ).toBe(403);
  await address.fill(viewer);
  await page.getByRole("button", { name: "Send me a link" }).click();
  await expect(page.locator("main")).toContainText("a link is on its way");
  // The link is on the page's own address, which is not served here, so it
  // is opened under /s/.
  const link = new URL(
    await mailedLink(viewer, /^Sign in to the Northwind Partners/, "/unlock"),
  );
  await open(page, `/s/northwind-partners/unlock${link.search}`);
  await page.getByRole("button", { name: "Open the page" }).click();
  await expect(page.locator("footer")).toContainText(
    "Signed in as viewer@example.com.",
  );
  await expect(page.getByRole("heading", { level: 1 })).toContainText(
    "Northwind Partners",
  );
  await expectNoOverflow(page, "the private page, signed in");
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByLabel("Email", { exact: true })).toBeVisible();
});

test("an empty page says nothing is checked", async ({ page }) => {
  await open(page, "/s/fresh-page");
  await expect(page.getByRole("heading", { level: 1 })).toContainText(
    "not checked yet",
  );
  const badge = await page.request.get("/s/fresh-page/badge.json");
  expect((await badge.json()).message).toBe("unknown");
});

test("status.json and the badge carry the state and its age", async ({
  page,
}) => {
  const res = await page.request.get("/s/northwind/status.json");
  const json = await res.json();
  expect(json.page.status).toBe("major");
  expect(typeof json.page.stale).toBe("boolean");
  const named = (name: string) =>
    json.monitors.find((m: { name: string }) => m.name === name);
  const checkout = named("Checkout");
  expect(checkout).toMatchObject({ status: "down", stated: "major" });
  // Nothing checks during the journeys, so the seed's last reading turns
  // late five minutes in, which a long run reaches: late follows its age.
  const age = Date.now() - Date.parse(checkout.lastCheckedAt);
  if (age < 4.5 * 60_000) expect(checkout.late).toBe(false);
  if (age > 5.5 * 60_000) expect(checkout.late).toBe(true);
  expect(named("Mobile app")).toMatchObject({
    status: "down",
    stated: "partial",
  });
  expect(named("TLS certificate")).toMatchObject({ stated: "maintenance" });
  expect(named("API")).toMatchObject({ stated: null });
  // The badge says how old a late reading is, by the same age.
  const badge = await page.request.get("/s/northwind/badge.json");
  const message = (await badge.json()).message as string;
  expect(message).toMatch(/^down(, checked \d+ min ago)?$/);
  if (age < 4.5 * 60_000) expect(message).toBe("down");
  if (age > 5.5 * 60_000) expect(message).not.toBe("down");
  const atom = await page.request.get("/s/northwind/feed.atom");
  expect(await atom.text()).toContain("Post-mortem: Summary");
});

test("unsubscribing is a page with a button, not a GET", async ({ page }) => {
  // One address per project: the database is shared by both.
  const n = test.info().project.name === "phone" ? 2 : 1;
  await open(page, `/unsubscribe?token=tok${n}`);
  await expect(page.locator("body")).toContainText(`person${n}@example.com`);
  // Opening the link removed nothing.
  await page.reload();
  await expect(page.locator("body")).toContainText(`person${n}@example.com`);
  // The button posts, and the answer sends the visitor to the page's own
  // address, which is not served here, so the redirect is checked as such.
  const res = await page.request.post("/unsubscribe", {
    form: { token: `tok${n}` },
    maxRedirects: 0,
  });
  expect(res.status()).toBe(303);
  expect(res.headers().location).toContain("subscribe=unsubscribed#updates");
  await page.goto(`/unsubscribe?token=tok${n}`);
  await expect(page.locator("body")).toContainText("no longer valid");
});

test.describe("in the visitor's time zone", () => {
  test.use({ timezoneId: "America/New_York" });

  test("the page writes its times in the browser's zone", async ({ page }) => {
    await open(page, "/s/northwind");
    await expect(page.locator("footer")).toContainText(
      "Times are America/New_York.",
    );
    // Each time says which moment it is, whatever zone it is written in.
    const time = page.locator("main time").first();
    await expect(time).toHaveAttribute("title", /America\/New_York$/);
  });
});
