import Database from "better-sqlite3";
import { totpCode } from "../src/lib/test-totp";
import {
  expect,
  expectNoOverflow,
  FAKE_IDP,
  FAKE_SLACK,
  JOURNEY_DB,
  mailedLink,
  open,
  OWNER_STATE,
  settingForm,
  teammate,
  test,
} from "./journeys";

/** What an owner does in the dashboard, signed in by auth.setup.ts. */

test.use({ storageState: OWNER_STATE });

test("every dashboard screen fits the screen", async ({ page }) => {
  for (const path of [
    "/app",
    "/app/pages",
    "/app/p1",
    "/app/p1/monitors",
    "/app/p1/monitors/import",
    "/app/p1/incidents",
    "/app/p1/incidents/i1",
    "/app/p1/incidents/i2",
    "/app/p1/incidents/templates",
    "/app/p1/subscribers",
    "/app/p1/settings",
    "/app/p1/settings/appearance",
    "/app/p1/settings/access",
    "/app/p4/settings/access",
    "/app/p1/settings/alerts",
    "/app/p1/settings/domain",
    "/app/p1/settings/embed",
    "/app/account",
    "/app/account/security",
    "/app/account/data",
    "/app/account/team",
    "/app/account/alerts",
    "/app/account/keys",
    "/app/account/audit",
    "/app/p3",
    "/app/p3/monitors?setup=1",
    "/app/account/connected-apps",
    "/app/account/paging",
    "/app/account/logs",
    "/app/server",
    "/app/probers",
  ])
    await open(page, path);
});

test("a setting the environment decides is shown on Server, not changed there", async ({
  page,
}) => {
  await open(page, "/app/server");
  const main = page.locator("main");
  await expect(main).toContainText("Set in the environment APP_URL");
  await expect(settingForm(page, "address")).toHaveCount(0);
  await expect(settingForm(page, "homePage")).toBeVisible();
});

test("the overview names what is down, failing monitors first", async ({
  page,
}) => {
  await open(page, "/app/p1");
  const main = page.locator("main");
  await expect(main).toContainText("Checkout is down.");
  await expect(main).toContainText("Dashboard is slow.");
  // The failing monitor's row comes first and starts open, on its chart.
  const rows = main.locator("table tbody tr");
  await expect(rows.first()).toContainText("Checkout");
  await expect(
    rows
      .first()
      .getByRole("button", { name: /Checkout/ })
      .first(),
  ).toHaveAttribute("aria-expanded", "true");
  await expect(
    main.getByRole("link", { name: "History" }).first(),
  ).toBeVisible();
  // The list of projects puts the one with trouble first and says so;
  // the old address of the list of pages leads there.
  await open(page, "/app/pages");
  await page.waitForURL((u) => u.pathname === "/app/projects");
  const first = page.locator("main tbody tr").first();
  await expect(first).toContainText("Northwind");
  await expect(first).toContainText("Down");
});

test("the person menu leads to the account's pages, and Escape closes it alone", async ({
  page,
}) => {
  await open(page, "/app");
  // On a phone the row is in the sheet behind the Menu button.
  const sheet = page.getByRole("button", { name: "Menu", exact: true });
  const phone = await sheet.isVisible();
  if (phone) await sheet.click();
  const row = page.locator('button[aria-label$=", account"]:visible');
  await row.click();
  const panel = page.locator(".person-menu");
  await expect(panel).toContainText("owner@example.com");
  await expect(panel.getByRole("link", { name: /^Docs/ })).toBeVisible();
  await expect(panel.getByRole("button", { name: "Sign out" })).toBeVisible();
  await expectNoOverflow(page, "the person menu");
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  await expect(row).toBeFocused();
  if (phone)
    await expect(page.getByRole("dialog", { name: "Menu" })).toBeVisible();
  await row.click();
  await panel.getByRole("link", { name: "Members" }).click();
  await expect(page).toHaveURL(/\/app\/account\/team$/);
});

test("a page starts from one address and takes several more at once", async ({
  page,
}) => {
  await open(page, "/app/new");
  await page.getByLabel("Site to check").fill("shop.example.com");
  await expect(page.getByLabel("Page name")).toHaveValue("Example");
  await page
    .getByLabel("Page name")
    .fill(`Journey ${test.info().project.name}`);
  await page.getByRole("button", { name: "Create the page" }).click();
  await page.waitForURL(/\/app\/[^/]+\/monitors/);
  await expect(page.locator("main")).toContainText("shop.example.com");
  await expectNoOverflow(page, "the new page's monitors");
  await page.getByRole("button", { name: "Paste several addresses" }).click();
  await page
    .getByLabel("Addresses, one per line")
    .fill("api.example.com/health\nshop.example.com\nstatus.example.com");
  await page.getByRole("button", { name: "Add monitors" }).click();
  await expect(page.locator("main")).toContainText(
    "Added 2 monitors. Skipped shop.example.com (already on the page).",
  );
  await expect(page.locator("main")).toContainText("status.example.com");
  await expectNoOverflow(page, "after pasting addresses");
});

test("creating a page, adding each kind of monitor, archiving one and restoring it", async ({
  page,
}) => {
  await open(page, "/app/new");
  await page.getByLabel("Page name").fill(`Kinds ${test.info().project.name}`);
  await page.getByRole("button", { name: /Create/ }).click();
  await page.waitForURL(/\/app\/[^/]+\/monitors/);
  await expectNoOverflow(page, "the new page's monitors");
  const add = async (type: string, name: string, target: string) => {
    const form = page.locator("#add form").first();
    if (type !== "HTTP")
      await form.locator("label", { hasText: type }).first().click();
    await form.locator('input[name="name"]').fill(name);
    const url = form.locator('input[name="url"]');
    if (await url.isVisible()) await url.fill(target);
    await form.getByRole("button", { name: /^Add / }).click();
    await expect(page.locator("main")).toContainText(name);
    await expectNoOverflow(page, `after adding ${name}`);
  };
  await add("HTTP", "Website", "https://www.example.com");
  await add("Component", "Mobile app", "");

  // Archived from its menu (the row's "..." button is named after it),
  // listed under Archived, and restored.
  await page.getByRole("button", { name: "Website", exact: true }).click();
  await page.getByRole("menuitem", { name: "Archive monitor" }).click();
  const archived = page.getByRole("region", { name: "Archived" });
  await expect(archived).toContainText("Website");
  await expect(archived).toContainText("www.example.com");
  const card = page.getByRole("heading", { level: 3, name: "Website" });
  await expect(card).toHaveCount(0);
  await expectNoOverflow(page, "with an archived monitor");
  await archived.getByRole("button", { name: "Restore Website" }).click();
  await expect(archived).toHaveCount(0);
  await expect(card).toBeVisible();
});

test("an incident is opened, updated and resolved", async ({ page }) => {
  await open(page, "/app/p1/incidents");
  await page.getByLabel("Title").first().fill("Journey incident");
  await page.getByLabel("First update").fill("We are looking into it.");
  await page.getByRole("button", { name: "Open incident" }).click();
  await page.waitForURL(/\/incidents\/[^/]+$/);
  await expect(page.locator("main")).toContainText("Journey incident");
  await page.locator("main").getByLabel("Status").selectOption("resolved");
  await page.getByLabel("Update", { exact: true }).fill("Fixed.");
  await page.getByRole("button", { name: "Post update" }).click();
  await expect(page.locator("main")).toContainText(/Resolved after/);
  // Once resolved, the post-mortem is open for the write-up.
  await expect(page.getByLabel("Post-mortem")).toBeVisible();
  await expectNoOverflow(page, "the resolved incident");
});

test("a past incident goes into the history without a mail", async ({
  page,
}) => {
  await open(page, "/app/p1/incidents");
  await page.getByLabel("Title").first().fill("Journey outage last week");
  await page.getByLabel("It is already over").check();
  await expect(page.getByLabel(/^Started/)).toBeVisible();
  await expect(page.getByLabel("Tell subscribers")).toHaveCount(0);
  await page.getByRole("button", { name: "Add past incident" }).click();
  await page.waitForURL(/\/incidents\/[^/]+$/);
  await expect(page.locator("main")).toContainText(/Resolved after/);
});

test("maintenance that repeats is planned once, is in the calendar, and stops", async ({
  page,
}) => {
  await open(page, "/app/p1/incidents");
  await page.getByRole("button", { name: "Plan maintenance" }).click();
  const title = `Weekly backup ${test.info().project.name}`;
  const form = page.locator("main aside form");
  await form.getByLabel("Title").fill(title);
  const repeats = form.getByLabel("Repeats");
  await repeats.selectOption({ index: 1 });
  await expect(repeats).toHaveValue("weekly");
  await expectNoOverflow(page, "the maintenance form");
  await form.getByRole("button", { name: "Plan maintenance" }).click();
  await page.waitForURL(/\/incidents\/[^/]+$/);
  const main = page.locator("main");
  await expect(main).toContainText(/Every week on \w+day at \d\d:\d\d/);
  const calendar = async () => {
    const res = await page.request.get("/s/northwind/maintenance.ics");
    expect(res.headers()["content-type"]).toContain("text/calendar");
    return (await res.text()).split(title).length - 1;
  };
  // The one planned, and every week for 90 days after it.
  expect(await calendar()).toBeGreaterThan(10);
  await main.getByRole("button", { name: "Stop repeating" }).click();
  await main.getByRole("button", { name: "Stop repeating" }).click();
  await expect(main).toContainText(/Repeated every week/);
  expect(await calendar()).toBe(1);
});

test.describe("outside UTC", () => {
  // Only a zone other than UTC formats through Intl, which throws on no date.
  test.use({ timezoneId: "Europe/Copenhagen" });

  test("a date half typed leaves the maintenance form standing", async ({
    page,
  }) => {
    // Chromium's phone emulation from Playwright 1.64 takes no keys in a
    // date field (a phone picks the date instead), so typing is desktop's.
    test.skip(
      test.info().project.name === "phone",
      "a phone picks a date, it does not type one",
    );
    await open(page, "/app/p1/incidents");
    await page.getByRole("button", { name: "Plan maintenance" }).click();
    const form = page.locator("main aside form");
    const starts = form.getByLabel(/^Starts/);
    await starts.focus();
    // One digit in the first part leaves the field without a date.
    await page.keyboard.type("0");
    await expect(form.locator('input[name="startsAt"]')).toHaveValue("");
    await expect(starts).toBeVisible();
    await expect(form.getByLabel("Title")).toBeVisible();
  });
});

test("an update's text is fixed without telling anyone", async ({ page }) => {
  await open(page, "/app/p1/incidents/i2");
  const updates = page.locator("main ol").first();
  await updates.getByRole("button", { name: /^Edit/ }).first().click();
  const box = updates.locator("textarea");
  await box.fill("API is responding again. The pool was raised.");
  await updates.getByRole("button", { name: "Save" }).click();
  await expect(updates).toContainText("Saved. Nobody is told.");
  await open(page, "/s/northwind/incidents/i2");
  await expect(page.locator("main")).toContainText("The pool was raised.");
});

test("the update form can post without telling subscribers", async ({
  page,
}) => {
  await open(page, "/app/p1/incidents/i1");
  const tell = page.getByLabel("Tell subscribers");
  await expect(tell).toBeChecked();
  await tell.uncheck();
  await expect(page.locator("main")).toContainText("Subscribers are not told.");
});

test("the subscribers page shows the list and the delivery record", async ({
  page,
}) => {
  await open(page, "/app/p1/subscribers");
  const main = page.locator("main");
  await expect(main).toContainText("person0@example.com");
  await expect(main).toContainText("Delivery record");
  await expect(main).toContainText("not confirmed");
});

test("alert destinations are the account's, ticked page by page", async ({
  page,
}) => {
  const name = `https://discord.com/api/webhooks/journey-${test.info().project.name}`;
  await open(page, "/app/p1/settings/alerts");
  const main = page.locator("main");
  // The seeded Slack channel is the account's, not ticked here.
  await expect(main.getByLabel(/#ops in Northwind/)).not.toBeChecked();
  await page.getByRole("button", { name: "+ Discord" }).click();
  await page.getByLabel("Discord webhook URL").fill(name);
  await page.getByRole("button", { name: "Save notifications" }).click();
  await expect(main).toContainText("Notifications saved.");
  await expect(main.getByLabel(/discord\.com/)).toBeChecked();
  await expectNoOverflow(page, "notifications with a new destination");
  await open(page, "/app/account/alerts");
  const row = main.locator("li", { hasText: "discord.com" });
  await expect(row).toContainText("Used by Northwind.");
  await expect(main).toContainText("waiting for the link sent to it");
  // Removing sits in the row's menu, behind the browser's own dialog.
  page.on("dialog", (d) => d.accept());
  await row.getByRole("button", { name: /^More for/ }).click();
  await page.getByRole("menuitem", { name: "Remove" }).click();
  await expect(main.locator("li", { hasText: "discord.com" })).toHaveCount(0);
});

test("Telegram, Pushover and Microsoft Teams are added under Settings, Destinations, and a test reaches each", async ({
  page,
  request,
}) => {
  const project = test.info().project.name;
  const stamp = Date.now();
  const main = page.locator("main");
  const arrived = async (path: string) =>
    (
      (await (await request.get(`${FAKE_SLACK}/received`)).json()) as Array<{
        path: string;
        payload: Record<string, unknown>;
      }>
    ).filter((r) => r.path === path);
  const said = async (path: string) =>
    (await arrived(path)).map((r) => JSON.stringify(r.payload)).join("\n");
  const bot = `123456789:journey-${project}-token-0123456789`;
  const app = "journeyapplicationtoken0123456".slice(0, 30);
  // Each run's chat, user and workflow are new.
  const chat = `-100${stamp}`;
  const user = `u${project}`.padEnd(17, "x") + String(stamp);
  const workflow = `/workflows/${project}-${stamp}/triggers/manual/paths/invoke`;

  await open(page, "/app/account/alerts");
  const add = async (kind: string, fill: () => Promise<void>) => {
    await main.getByRole("button", { name: `+ ${kind}` }).click();
    await fill();
    await expectNoOverflow(page, `the ${kind} fields`);
    await main.getByRole("button", { name: "Add destination" }).click();
    await expect(main.getByText("Added.")).toBeVisible();
  };
  const sendTest = async (row: import("@playwright/test").Locator) => {
    await row.getByRole("button", { name: "Send a test" }).click();
    await expect(row).toContainText("Sent.");
  };

  await add("Telegram", async () => {
    await expect(main).toContainText("Make a bot with @BotFather");
    await main.getByLabel("Bot token", { exact: true }).fill(bot);
    await main.getByLabel("Chat ID", { exact: true }).fill(chat);
  });
  const telegram = main.locator("li", { hasText: `chat ${chat}` });
  await expect(telegram).toContainText("Telegram.");
  await sendTest(telegram);
  await expect.poll(() => said(`/telegram/${chat}`)).toContain("test alert");

  await add("Pushover", async () => {
    await main.getByLabel("Application token", { exact: true }).fill(app);
    // Exact: a row's menu reads "More for user key ending ...".
    await main.getByLabel("User key", { exact: true }).fill(user);
    await main.getByLabel("Repeat until acknowledged").check();
  });
  const pushover = main.locator("li", {
    hasText: `user key ending ${user.slice(-4)}`,
  });
  await sendTest(pushover);
  await expect
    .poll(async () => (await arrived(`/pushover/${user}`))[0]?.payload)
    .toMatchObject({ title: "StatOSS: test alert", priority: "0" });

  await add("Microsoft Teams", async () => {
    await main
      .getByLabel("Teams workflow URL")
      .fill(`${FAKE_SLACK}${workflow}`);
  });
  // Named by the stand-in's host; the newest is listed last.
  const teams = main
    .locator("li", { hasText: new URL(FAKE_SLACK).host })
    .last();
  await expect(teams).toContainText("Microsoft Teams.");
  await sendTest(teams);
  await expect.poll(() => said(workflow)).toContain("StatOSS: test alert");
  await expectNoOverflow(page, "the account's alerts with the three");

  // No token goes back to the browser.
  expect(await page.content()).not.toContain(bot);
  expect(await page.content()).not.toContain(app);

  // A new chat with the token left blank keeps the token.
  const moved = `-200${stamp}`;
  // Editing sits in the row's menu.
  await telegram.getByRole("button", { name: /^More for/ }).click();
  await page.getByRole("menuitem", { name: "Edit" }).click();
  await expect(telegram.getByLabel("Bot token")).toHaveValue("");
  await telegram.getByLabel("Chat ID").fill(moved);
  await expectNoOverflow(page, "the Telegram change form");
  await telegram.getByRole("button", { name: "Save" }).click();
  const movedRow = main.locator("li", { hasText: `chat ${moved}` });
  await sendTest(movedRow);
  await expect.poll(() => said(`/telegram/${moved}`)).toContain("test alert");

  // The page's Settings, Notifications lists them and ticks them like the rest.
  await open(page, "/app/p1/settings/alerts");
  const box = main.getByLabel(new RegExp(`chat ${moved}`));
  await expect(box).not.toBeChecked();
  await expect(
    main.getByLabel(new RegExp(`user key ending ${user.slice(-4)}`)),
  ).toBeVisible();
  await box.check();
  await page.getByRole("button", { name: "Save notifications" }).click();
  await expect(main).toContainText("Notifications saved.");
  await expect(box).toBeChecked();
  await expectNoOverflow(page, "notifications with the three");

  // Off again, so the list stays short for the next run. Removing sits in
  // each row's menu, behind the browser's own dialog.
  await open(page, "/app/account/alerts");
  page.on("dialog", (d) => d.accept());
  for (const row of [movedRow, pushover, teams]) {
    await row.getByRole("button", { name: /^More for/ }).click();
    await page.getByRole("menuitem", { name: "Remove" }).click();
    await expect(row).toHaveCount(0);
  }
});

test("Add to Slack lists the channel, and an update is posted in it", async ({
  page,
  request,
}) => {
  const said = async (text: string) => {
    const received = (await (
      await request.get(`${FAKE_SLACK}/received`)
    ).json()) as Array<{ payload: { text?: string } }>;
    return received.some((r) => r.payload.text?.includes(text) === true);
  };
  await open(page, "/s/northwind#updates");
  // Slack sends the visitor back to the page's own address, a subdomain the
  // journeys cannot open: seeing the browser asked for it is enough, and the
  // rest happens in a tab of its own, clear of that failing load.
  const back = page.waitForRequest(
    /northwind\.statoss\.test\/\?subscribe=slack/,
  );
  await page.getByRole("button", { name: "Add to Slack" }).click();
  await back;
  const tab = await page.context().newPage();
  await open(tab, "/s/northwind?subscribe=slack#updates");
  await expect(tab.locator("#updates")).toContainText(
    "Connected. Incident updates are posted in that channel.",
  );
  await expect.poll(() => said("Incident updates from")).toBe(true);
  await open(tab, "/app/p1/subscribers");
  await expect(tab.locator("main")).toContainText("#status in Acme");
  const update = `Slack journey, ${test.info().project.name}.`;
  await open(tab, "/app/p1/incidents/i1");
  await tab.getByLabel("Update", { exact: true }).fill(update);
  await tab.getByRole("button", { name: "Post update" }).click();
  await expect(tab.locator("main")).toContainText("Update posted.");
  await expect.poll(() => said(update)).toBe(true);
  await tab.close();
});

test("a Discord channel pasted on the page confirms from the channel, and gets updates", async ({
  page,
  request,
}) => {
  // Discord's webhook ids are numbers; each run's channel is new.
  const path = `/api/webhooks/${Date.now()}/journey-${test.info().project.name}`;
  const posts = async () =>
    (
      (await (await request.get(`${FAKE_SLACK}/received`)).json()) as Array<{
        path: string;
        payload: { embeds?: Array<{ title?: string; description?: string }> };
      }>
    )
      .filter((r) => r.path === path)
      .map((r) => r.payload.embeds?.[0] ?? {});
  await open(page, "/s/northwind#updates");
  await page.getByText("Discord or Teams").click();
  await page.getByLabel("Channel webhook URL").fill(`${FAKE_SLACK}${path}`);
  await page.getByRole("button", { name: "Add channel" }).click();
  await expect(page.locator("#updates")).toContainText(
    "A message in the channel has the link to confirm.",
  );
  await expectNoOverflow(page, "the page after a channel was pasted");
  // The link in the channel's message, opened under /s/ like the email's.
  let confirm = "";
  await expect
    .poll(async () => {
      const text = (await posts())[0]?.description ?? "";
      confirm = /\[Confirm\]\(([^)]+)\)/.exec(text)?.[1] ?? "";
      return confirm;
    })
    .not.toBe("");
  const token = new URL(confirm).searchParams.get("token");
  await open(page, `/s/northwind/confirm?token=${token}`);
  await expect(page.locator("main")).toContainText(
    "Status on Discord will get",
  );
  await page.getByRole("button", { name: "Confirm" }).click();
  await expect(page.locator("#updates")).toContainText(
    "Confirmed. Incident updates are posted in that channel.",
  );
  await expect
    .poll(async () =>
      (await posts()).some((e) => e.title === "Updates from Northwind"),
    )
    .toBe(true);
  await open(page, "/app/p1/subscribers");
  const row = page.locator("main li", { hasText: "Status on Discord" }).first();
  await expect(row).toContainText("Discord");
  const update = `Discord journey, ${test.info().project.name}.`;
  await open(page, "/app/p1/incidents/i1");
  await page.getByLabel("Update", { exact: true }).fill(update);
  await page.getByRole("button", { name: "Post update" }).click();
  await expect(page.locator("main")).toContainText("Update posted.");
  // Every subscriber is sent to in turn, the seed's webhook that no DNS
  // answers among them, so this can take longer than a poll's default.
  await expect
    .poll(
      async () =>
        (await posts()).some((e) => e.description?.includes(update) === true),
      { timeout: 20_000 },
    )
    .toBe(true);
  // Off again, so the list stays short for the next run.
  await open(page, "/app/p1/subscribers");
  await row.getByRole("button", { name: "Remove" }).click();
  await row.getByRole("button", { name: /^Yes/ }).click();
});

test("subscribers come in from a paste, go out as CSV, and pick monitors from their link", async ({
  page,
}) => {
  const project = test.info().project.name;
  await open(page, "/app/p1/subscribers");
  const main = page.locator("main");
  await main
    .getByRole("textbox", { name: /^Import\b/ })
    .fill(
      [
        "email",
        `imported-a-${project}@example.com`,
        `imported-b-${project}@example.com`,
        "person0@example.com",
        "not-an-address",
      ].join("\n"),
    );
  await main.getByRole("button", { name: "Read", exact: true }).click();
  await expect(main).toContainText("2 to add");
  await expect(main).toContainText("1 already on the list, 1 not addresses");
  await main.getByRole("button", { name: "Import 2" }).click();
  await expect(main).toContainText("Tick that these people asked");
  await main.getByLabel(/These people asked/).check();
  await main.getByRole("button", { name: "Import 2" }).click();
  await expect(main).toContainText("2 added.");
  await expect(main).toContainText(`imported-a-${project}@example.com`);
  await expectNoOverflow(page, "the subscribers tab after an import");
  const csv = await (
    await page.request.get("/app/p1/subscribers/export")
  ).text();
  expect(csv).toContain(`imported-b-${project}@example.com,email`);
  expect(csv).not.toContain("hooks.slack.com");

  // The link in every mail: what person2 follows, changed and put back.
  await open(page, "/subscription?token=tok2");
  const body = page.locator("main");
  await expect(body).toContainText(
    "person2@example.com gets incidents on 2 monitors",
  );
  const ticked = body.locator("input[type=checkbox]:checked");
  const first = ticked.first();
  const id = await first.getAttribute("value");
  await first.uncheck();
  await body.getByRole("button", { name: "Save" }).click();
  await expect(body).toContainText("Saved.");
  await expect(body).toContainText("incidents on one monitor");
  await expectNoOverflow(page, "the page that changes what a subscriber gets");
  await body.locator(`input[value="${id}"]`).check();
  await body.getByRole("button", { name: "Save" }).click();
  await expect(body).toContainText("incidents on 2 monitors");
});

test("Add to Discord lists the channel, and tells the channel", async ({
  page,
  request,
}) => {
  const welcomed = async () =>
    (
      (await (await request.get(`${FAKE_SLACK}/received`)).json()) as Array<{
        path: string;
        payload: { embeds?: Array<{ title?: string }> };
      }>
    ).filter(
      (r) =>
        r.path.startsWith("/api/webhooks/8") &&
        r.payload.embeds?.[0]?.title === "Updates from Northwind",
    ).length;
  const before = await welcomed();
  await open(page, "/s/northwind#updates");
  // Discord sends the visitor back to the page's own address, a subdomain
  // the journeys cannot open, as Slack does.
  const back = page.waitForRequest(
    /northwind\.statoss\.test\/\?subscribe=discord/,
  );
  await page.getByRole("button", { name: "Add to Discord" }).click();
  await back;
  await expect.poll(welcomed).toBe(before + 1);
  const tab = await page.context().newPage();
  await open(tab, "/app/p1/subscribers");
  const row = tab.locator("main li", { hasText: "A Discord channel" }).first();
  await expect(row).toBeVisible();
  await row.getByRole("button", { name: "Remove" }).click();
  await row.getByRole("button", { name: /^Yes/ }).click();
  await tab.close();
});

test("Connect Slack adds a channel to a page's alerts", async ({ page }) => {
  await open(page, "/app/p3/settings/alerts");
  await page.getByRole("button", { name: "+ Slack" }).click();
  await page.getByRole("button", { name: "Connect Slack" }).click();
  await page.waitForURL(/\/app\/p3\/settings\/alerts\?slack=connected/);
  const main = page.locator("main");
  await expect(main).toContainText("Slack connected, ticked for this page.");
  // Each run connects a channel of its own; the newest is listed last.
  await expect(main.getByLabel(/#status in Acme/).last()).toBeChecked();
  await expectNoOverflow(page, "notifications after Connect Slack");
});

test("a test alert lands on the delivery record", async ({ page }) => {
  await open(page, "/app/p1/settings/alerts");
  await page.getByRole("button", { name: "Send a test alert" }).click();
  await expect(page.locator("main")).toContainText(/Sent to|failed/);
  await page.reload();
  await expect(page.locator("main")).toContainText("Test alert");
});

test("a page's time zone is picked from the list", async ({ page }) => {
  await open(page, "/app/p1/settings/appearance");
  const zone = page.getByLabel("Time zone");
  const before = await zone.inputValue();
  await zone.selectOption("Asia/Tokyo");
  await page.getByRole("button", { name: "Save appearance" }).click();
  await expect(page.getByText("Appearance saved.")).toBeVisible();
  await open(page, "/app/p1/settings/appearance");
  await expect(zone).toHaveValue("Asia/Tokyo");
  // Put the page back for the next project's run.
  await zone.selectOption(before);
  await page.getByRole("button", { name: "Save appearance" }).click();
  await expect(page.getByText("Appearance saved.")).toBeVisible();
});

test("a page counts response times from the regions it picks", async ({
  page,
}) => {
  await open(page, "/app/p1/settings");
  const picks = page.getByRole("group", { name: "Response times from" });
  // Europe, where the boxes are, until the owner says more.
  await expect(picks.getByLabel("Europe")).toBeChecked();
  await expect(picks.getByLabel("Asia")).not.toBeChecked();
  const america = picks.getByLabel("North America");
  await america.check();
  await page.getByRole("button", { name: "Save page" }).click();
  await expect(page.getByText("Page saved.")).toBeVisible();
  // Every region still counts toward uptime.
  const uptime = page.getByRole("group", { name: "Outages count in" });
  await expect(uptime.getByLabel("Asia")).toBeChecked();
  // A monitor can pick its own.
  await open(page, "/app/p1/monitors");
  await page.getByRole("button", { name: "Edit" }).first().click();
  const own = page.getByLabel("Response times from");
  await own.selectOption("own");
  await expect(
    page.getByRole("checkbox", { name: "North America" }),
  ).toBeVisible();
  // Or be checked from one region alone, of those that have a prober.
  const only = page.getByRole("combobox", { name: /Check from/ });
  await expect(only).toHaveValue("");
  expect(await only.locator("option").allTextContents()).toEqual([
    "Every region",
    "Europe only",
    "North America only",
    "Asia only",
  ]);
  // Put the page back for the next project's run.
  await open(page, "/app/p1/settings");
  await picks.getByLabel("North America").uncheck();
  await page.getByRole("button", { name: "Save page" }).click();
  await expect(page.getByText("Page saved.")).toBeVisible();
});

test("a page and a monitor pick the place a region's checks run from", async ({
  page,
}) => {
  await open(page, "/app/p1/settings");
  const from = page.getByRole("group", { name: "Home place" });
  const europe = from.getByRole("combobox", { name: /Europe/ });
  // The fastest place until the owner names one.
  await expect(europe).toHaveValue("");
  await europe.selectOption("falkenstein");
  await page.getByRole("button", { name: "Save page" }).click();
  await expect(page.getByText("Page saved.")).toBeVisible();
  await page.reload();
  await expect(europe).toHaveValue("falkenstein");
  // A monitor follows the page until it picks its own.
  await open(page, "/app/p1/monitors");
  await page.getByRole("button", { name: "Edit" }).first().click();
  const own = page.getByRole("combobox", { name: /Home place in Europe/ });
  await expect(own).toHaveValue("");
  await expect(own.locator("option:checked")).toHaveText(
    "Same as the page (Falkenstein, Germany)",
  );
  await own.selectOption("europe");
  await expectNoOverflow(page, "the monitor form with a place to check from");
  await page.getByRole("button", { name: "Save monitor" }).click();
  await page.reload();
  await page.getByRole("button", { name: "Edit" }).first().click();
  await expect(own).toHaveValue("europe");
  // Put both back for the next project's run.
  await own.selectOption("");
  await page.getByRole("button", { name: "Save monitor" }).click();
  await open(page, "/app/p1/settings");
  await europe.selectOption("");
  await page.getByRole("button", { name: "Save page" }).click();
  await expect(page.getByText("Page saved.")).toBeVisible();
});

test("a monitor can be slow above a different number in one region", async ({
  page,
}) => {
  await open(page, "/app/p1/monitors");
  const card = page.locator("main article").first();
  await card.getByRole("button", { name: "Edit" }).click();
  const byRegion = page.getByLabel("Slow above, by region");
  await expect(byRegion).toHaveValue("same");
  await byRegion.selectOption("own");
  const america = page.getByRole("spinbutton", { name: "North America" });
  // Empty, it shows the number above.
  await expect(america).toHaveAttribute("placeholder", "400");
  await america.fill("900");
  await expectNoOverflow(page, "the monitor form with region thresholds");
  await page.getByRole("button", { name: "Save monitor" }).click();
  await expect(page.locator("main")).toContainText(
    "slow above 400 ms, 900 ms from North America",
  );
  await page.reload();
  await card.getByRole("button", { name: "Edit" }).click();
  await expect(byRegion).toHaveValue("own");
  await expect(america).toHaveValue("900");
  // Back to one number everywhere, for the next project's run.
  await byRegion.selectOption("same");
  await page.getByRole("button", { name: "Save monitor" }).click();
  await expect(page.locator("main")).not.toContainText("from North America");
  await expect(page.locator("main")).toContainText("slow above 400 ms");
});

test("someone invited to the team joins it and works in it", async ({
  page,
  browser,
}) => {
  const tess = teammate(test.info().project.name);
  await open(page, "/app/account/team");
  const main = page.locator("main");
  await page.getByLabel("Email").fill(tess.email);
  await page.getByRole("button", { name: "Send invitation" }).click();
  await expect(main).toContainText(`Invited ${tess.email}.`);
  await expect(main.locator("li", { hasText: tess.email })).toContainText(
    "Member, invited",
  );
  await expectNoOverflow(page, "the team tab with an invitation");
  const link = await mailedLink(tess.email, /invited you to/, "/invite/");
  const invite = new URL(link).pathname;

  // Nobody signed in: a context gets the owner's cookies unless told not to.
  const other = await browser.newContext({
    storageState: { cookies: [], origins: [] },
  });
  const theirs = await other.newPage();
  await open(theirs, invite);
  await expect(theirs.getByRole("heading", { level: 1 })).toContainText(
    "Join Owner",
  );
  await theirs.getByRole("link", { name: "Log in to join" }).click();
  await theirs.getByLabel("Email").fill(tess.email);
  await theirs.getByLabel("Password").fill(tess.password);
  await theirs.getByRole("button", { name: "Log in" }).click();
  await theirs.waitForURL(`**${invite}`);
  await theirs.getByRole("button", { name: "Join the team" }).click();
  await theirs.waitForURL(/\/app$/);
  // In the owner's team now: its pages, a way back to their own.
  await expect(theirs.locator("main")).toContainText("Northwind");
  // The team menu names the team they are in, and lists their own.
  const sheet = theirs.getByRole("button", { name: "Menu", exact: true });
  if (await sheet.isVisible()) await sheet.click();
  await theirs
    .getByRole("button", { name: "Switch team" })
    .filter({ visible: true })
    .click();
  await expect(
    theirs.getByRole("menuitem", { name: "Owner (now)" }),
  ).toBeVisible();
  await expect(theirs.getByRole("menuitem")).toHaveCount(2);
  await theirs.keyboard.press("Escape");
  if (await sheet.isVisible()) await theirs.keyboard.press("Escape");
  await expectNoOverflow(theirs, "the dashboard in someone else's team");
  // A member runs the pages but does not delete them.
  await open(theirs, "/app/p1/settings");
  await expect(theirs.locator("main")).toContainText(
    "The owner and admins can delete this page.",
  );
  await expect(
    theirs.locator("main").getByRole("button", { name: /^Delete / }),
  ).toHaveCount(0);
  await other.close();

  await open(page, "/app/account/team");
  const row = main.locator("li", { hasText: tess.email });
  await expect(row).toContainText(tess.name);
  // The page's Settings, Notifications has a box for them, off until ticked.
  await open(page, "/app/p1/settings/alerts");
  await expect(main.getByLabel(new RegExp(tess.email))).not.toBeChecked();
  await open(page, "/app/account/team");
  // Removing sits in the row's menu, behind the browser's own dialog.
  page.on("dialog", (d) => d.accept());
  await row.getByRole("button", { name: `More for ${tess.name}` }).click();
  await page.getByRole("menuitem", { name: "Remove" }).click();
  await expect(main.locator("li", { hasText: tess.email })).toHaveCount(0);
});

/**
 * Presses a sign-in button until it is not refused for going too fast:
 * better-auth allows three tries in ten seconds from one address, and the
 * desktop and phone runs share one.
 */
test("an IT admin with no account sets up single sign-on from a link", async ({
  page,
  browser,
}) => {
  test.setTimeout(90_000);
  await open(page, "/app/account/sso");
  const main = page.locator("main");
  // Empty: a link to copy, shown once.
  await main.getByRole("button", { name: "Send a link" }).click();
  const field = main.getByLabel("Setup link");
  await expect(field).toHaveValue(/\/sso\/setup\/[A-Za-z0-9_-]{30,}$/);
  const link = await field.inputValue();
  await expectNoOverflow(page, "single sign-on, a setup link made");

  // Someone not signed in, through the link alone.
  const other = await browser.newContext({
    storageState: { cookies: [], origins: [] },
  });
  const it = await other.newPage();
  await open(it, new URL(link).pathname);
  const box = it.locator("main");
  await expect(box.getByRole("heading", { level: 1 })).toHaveText(
    "Set up single sign-on",
  );
  await expect(box).toContainText("Owner (owner@example.com) asked you");
  await box.getByLabel("Identity provider").selectOption("oidc");
  await box.getByLabel("Email domain").fill("northwind-sso.example");
  await box.getByLabel("Issuer").fill(FAKE_IDP);
  await box.getByLabel("Client ID").fill("journey-client");
  await box.getByLabel("Client secret").fill("journey-secret");
  await box.getByRole("button", { name: "Save" }).click();
  await expect(box).toContainText("Add this TXT record");
  await expectNoOverflow(it, "the setup link, proving the domain");
  const db = new Database(JOURNEY_DB);
  db.pragma("busy_timeout = 5000");
  db.prepare("UPDATE sso_provider SET domain_verified = 1").run();
  db.close();
  await it.reload();
  await pressPastRateLimit(
    it,
    box.getByRole("button", { name: "Test a sign-in" }),
    /\/sso\/setup\/[^/]+\?error=/,
  );
  await expect(box.getByTestId("sso-test")).toContainText(
    "sam@northwind-sso.example",
  );
  await box.getByRole("button", { name: "Turn on" }).click();
  await expect(box.getByRole("heading", { level: 1 })).toHaveText(
    "Single sign-on is on",
  );
  // Spent: the link does nothing more, and nobody was signed in by it.
  await open(it, new URL(link).pathname);
  await expect(box).toContainText("You can close this page");
  await open(it, "/app");
  await it.waitForURL(/\/login/);
  await other.close();

  // The owner sees it on, by the address that tested it.
  await open(page, "/app/account/sso");
  await expect(main).toContainText("by sam@northwind-sso.example");
  // Removed again, for the next run against the same seed.
  await main.getByRole("button", { name: "Remove" }).click();
  await page.getByRole("button", { name: "Yes, remove it" }).click();
  await expect(main.getByLabel("Identity provider")).toBeVisible();
});

async function pressPastRateLimit(
  page: import("@playwright/test").Page,
  button: import("@playwright/test").Locator,
  arrived: RegExp,
): Promise<void> {
  for (let attempt = 0; attempt < 4; attempt++) {
    await button.click();
    const refused = page
      .locator("[role=alert]", { hasText: "Too many requests" })
      .waitFor({ timeout: 15_000 })
      .then(() => true);
    const through = page
      .waitForURL(arrived, { timeout: 15_000 })
      .then(() => false);
    if (!(await Promise.race([refused, through]))) return;
    await page.waitForTimeout(10_500);
  }
  throw new Error("still refused after four tries");
}

test("someone sets up two-factor sign-in and signs in with a code", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const project = test.info().project.name;
  const email = `twofactor-${project}@example.com`;
  const password = "teammate-Passw0rd";
  const context = await browser.newContext({
    storageState: { cookies: [], origins: [] },
  });
  const page = await context.newPage();
  const logIn = async (arrived: RegExp) => {
    await open(page, "/login");
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password").fill(password);
    await pressPastRateLimit(
      page,
      page.getByRole("button", { name: "Log in" }),
      arrived,
    );
  };
  await logIn(/\/app/);

  await open(page, "/app/account/security");
  const section = page.locator("section", { hasText: "Two-factor sign-in" });
  await section.getByLabel("Your password").fill(password);
  await section.getByRole("button", { name: "Set up" }).click();
  await expect(section.getByRole("img", { name: /QR code/ })).toBeVisible();
  await expectNoOverflow(page, "two-factor set-up");
  const key = (await page.getByTestId("totp-key").innerText()).replace(
    /\s/g,
    "",
  );
  await section.getByLabel("Code", { exact: true }).fill(totpCode(key));
  await section.getByRole("button", { name: "Turn on" }).click();
  await expect(section).toContainText("Backup codes");
  await section.getByRole("button", { name: "Done" }).click();
  await expect(section).toContainText("On, with an authenticator app.");

  // Signing in again asks for the code after the password.
  await context.clearCookies();
  await logIn(/\/login\/two-factor/);
  await expectNoOverflow(page, "the two-factor sign-in page");
  const field = page.getByLabel("Code from the authenticator app");
  await field.fill("000000");
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.locator("form [role=alert]")).toContainText(
    /That code is not right|Too many requests/,
  );
  await field.fill(totpCode(key));
  await pressPastRateLimit(
    page,
    page.getByRole("button", { name: "Continue" }),
    /\/app$/,
  );

  // Off again, for the next run against the same seed.
  await open(page, "/app/account/security");
  await section.getByLabel("Your password").fill(password);
  await section.getByRole("button", { name: "Turn off" }).click();
  await expect(section.getByRole("button", { name: "Set up" })).toBeVisible();
  await context.close();
});

test("the owner lets someone see a private page, and takes them off again", async ({
  page,
}, info) => {
  await open(page, "/app/p4/settings/access");
  const main = page.locator("main");
  const people = main.getByTestId("viewer");
  await expect(people.filter({ hasText: "viewer@example.com" })).toBeVisible();
  const email = `added-${info.project.name}@example.com`;
  await main.getByLabel("Email", { exact: true }).fill(email);
  await main.getByRole("button", { name: "Add", exact: true }).click();
  await expect(people.filter({ hasText: email })).toBeVisible();
  await expectNoOverflow(page, "a private page's access settings");
  await people
    .filter({ hasText: email })
    .getByRole("button", { name: "Remove" })
    .click();
  await expect(people.filter({ hasText: email })).toHaveCount(0);
});

test("the owner sets up single sign-on, and someone from the domain signs in through it", async ({
  page,
  browser,
}) => {
  test.setTimeout(90_000);
  await open(page, "/app/account/sso");
  const main = page.locator("main");
  await main.getByLabel("Identity provider").selectOption("oidc");
  await main.getByLabel("Email domain").fill("northwind-sso.example");
  await main.getByLabel("Issuer").fill(FAKE_IDP);
  await main.getByLabel("Client ID").fill("journey-client");
  await main.getByLabel("Client secret").fill("journey-secret");
  await main.getByRole("button", { name: "Save" }).click();
  await expect(main).toContainText("Add this TXT record");
  await expectNoOverflow(page, "single sign-on, proving the domain");
  // The record is looked up in DNS in production; here it is taken as found.
  const db = new Database(JOURNEY_DB);
  db.pragma("busy_timeout = 5000");
  db.prepare("UPDATE sso_provider SET domain_verified = 1").run();
  db.close();

  await page.reload();
  await pressPastRateLimit(
    page,
    main.getByRole("button", { name: "Test a sign-in" }),
    /\/app\/account\/sso\?error=/,
  );
  await expect(main.getByTestId("sso-test")).toContainText(
    "sam@northwind-sso.example",
  );
  await main.getByRole("button", { name: "Turn on" }).click();
  await expect(main).toContainText(
    "People from @northwind-sso.example who sign in through it join this team",
  );
  await expectNoOverflow(page, "single sign-on, on");

  // Sam, not signed in, through the identity provider into the team.
  const other = await browser.newContext({
    storageState: { cookies: [], origins: [] },
  });
  const sam = await other.newPage();
  await open(sam, "/login");
  await sam.getByRole("link", { name: "Sign in with single sign-on" }).click();
  await sam.getByLabel("Work email").fill("sam@northwind-sso.example");
  await pressPastRateLimit(
    sam,
    sam.getByRole("button", { name: "Continue" }),
    /\/app$/,
  );
  await expect(sam.locator("main")).toContainText("Northwind");
  await other.close();

  // Both are in the team's audit log.
  await open(page, "/app/account/audit");
  const events = main.getByTestId("audit-event");
  await expect(
    events
      .filter({
        hasText: "Turned on single sign-on for northwind-sso.example",
      })
      .first(),
  ).toBeVisible();
  await expect(
    events
      .filter({ hasText: "Signed in (single sign-on)" })
      .filter({ hasText: "sam@northwind-sso.example" })
      .first(),
  ).toBeVisible();

  // Removed again, for the next run against the same seed.
  await open(page, "/app/account/sso");
  await main.getByRole("button", { name: "Remove" }).click();
  await page.getByRole("button", { name: "Yes, remove it" }).click();
  await expect(main.getByLabel("Identity provider")).toBeVisible();
});
