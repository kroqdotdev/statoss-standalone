import { createHmac } from "node:crypto";
import {
  expect,
  expectNoOverflow,
  FAKE_SLACK,
  open,
  OWNER_STATE,
  test,
} from "./journeys";

/**
 * On-call, as the seeded owner: a source is made, alerts come in through
 * PagerDuty's and Opsgenie's formats, and the owner acknowledges and
 * resolves them. Each project makes its own source, so the phone run does
 * not meet the desktop run's alerts.
 */

test.use({ storageState: OWNER_STATE });

test("a source takes alerts from PagerDuty and Opsgenie senders, and they are acknowledged and resolved", async ({
  page,
}, info) => {
  const tag = info.project.name;
  await open(page, "/app/p1/alerts/sources");
  await page.getByLabel("Name").fill(`Grafana ${tag}`);
  await page.getByRole("button", { name: "Add source" }).click();
  await page.waitForURL(/\/alerts\/sources\/[\w-]+$/);
  await expectNoOverflow(page, "a source's page");
  const key = (
    await page
      .locator("code")
      .filter({ hasText: /^[0-9a-f]{32}$/ })
      .first()
      .textContent()
  )?.trim();
  expect(key).toMatch(/^[0-9a-f]{32}$/);

  const pd = await page.request.post("/api/intake/pagerduty/v2/enqueue", {
    data: {
      routing_key: key,
      event_action: "trigger",
      dedup_key: "db",
      payload: {
        summary: `Database down ${tag}`,
        source: "db1",
        severity: "critical",
        custom_details: { region: "eu-central" },
      },
    },
  });
  expect(pd.status()).toBe(202);
  const og = await page.request.post("/api/intake/opsgenie/v2/alerts", {
    headers: { authorization: `GenieKey ${key}` },
    data: { message: `Queue stuck ${tag}`, alias: "queue", priority: "P2" },
  });
  expect(og.status()).toBe(202);

  await open(page, "/app/p1/alerts");
  const db = page.locator("li", { hasText: `Database down ${tag}` });
  await expect(db).toBeVisible();
  await expect(
    page.locator("li", { hasText: `Queue stuck ${tag}` }),
  ).toBeVisible();
  await db.getByRole("button", { name: "Acknowledge" }).click();
  await expect(db.getByText("Acknowledged", { exact: true })).toBeVisible();

  await db
    .getByRole("link", { name: new RegExp(`Database down ${tag}`) })
    .click();
  await page.waitForURL(/\/alerts\/[\w-]+$/);
  await expectNoOverflow(page, "an alert's page");
  await expect(page.getByText("region", { exact: true })).toBeVisible();
  await page.getByLabel("Note").fill("Failing over to the replica.");
  await page.getByRole("button", { name: "Add note" }).click();
  await expect(page.getByText("Failing over to the replica.")).toBeVisible();
  await page.getByRole("button", { name: "Resolve" }).click();
  await expect(
    page.getByText("Resolved", { exact: true }).first(),
  ).toBeVisible();

  // Opsgenie closes its own by alias.
  const closed = await page.request.post(
    "/api/intake/opsgenie/v2/alerts/queue/close?identifierType=alias",
    { headers: { authorization: `GenieKey ${key}` }, data: {} },
  );
  expect(closed.status()).toBe(202);
  await open(page, "/app/on-call?state=resolved");
  await expect(page.getByText(`Queue stuck ${tag}`)).toBeVisible();
});

test("an alert opens an internal incident, which reaches the page only once published", async ({
  page,
}, info) => {
  const tag = info.project.name;
  await open(page, "/app/p1/alerts/sources");
  await page.getByLabel("Name").fill(`Sentry ${tag}`);
  await page.getByRole("button", { name: "Add source" }).click();
  await page.waitForURL(/\/alerts\/sources\/[\w-]+$/);
  const key = (
    await page
      .locator("code")
      .filter({ hasText: /^[0-9a-f]{32}$/ })
      .first()
      .textContent()
  )?.trim();
  const title = `Checkout errors ${tag}`;
  const sent = await page.request.post("/api/intake/pagerduty/v2/enqueue", {
    data: {
      routing_key: key,
      event_action: "trigger",
      payload: { summary: title, source: "checkout", severity: "error" },
    },
  });
  expect(sent.status()).toBe(202);

  await open(page, "/app/p1/alerts");
  await page.getByRole("link", { name: new RegExp(title) }).click();
  await page.waitForURL(/\/alerts\/[\w-]+$/);
  await page.getByRole("button", { name: "Open an incident" }).click();
  await expect(page.getByLabel("Internal, not on the page")).toBeChecked();
  await page
    .getByRole("button", { name: "Open incident", exact: true })
    .click();
  await page.waitForURL(/\/incidents\/[\w-]+$/);
  await expectNoOverflow(page, "an internal incident's page");
  await expect(page.getByRole("heading", { name: "Internal" })).toBeVisible();
  await expect(
    page.getByRole("link", { name: new RegExp(title) }),
  ).toBeVisible();

  await open(page, "/s/northwind");
  await expect(page.getByText(title)).toHaveCount(0);

  await page.goBack();
  await page.getByLabel("Tell subscribers").uncheck();
  await page.getByRole("button", { name: "Publish on the page" }).click();
  // Once public, the incident is an ordinary one: the panel goes.
  await expect(page.getByRole("heading", { name: "Internal" })).toHaveCount(0);
  await open(page, "/s/northwind");
  await expect(page.getByText(title).first()).toBeVisible();
});

test("a schedule and an escalation policy page the owner through their own Pushover", async ({
  page,
  request,
}, info) => {
  const tag = info.project.name;
  const stamp = Date.now();
  const main = page.locator("main");
  const user = `p${tag}`.padEnd(17, "x") + String(stamp);
  const app = "journeyapplicationtoken0123456".slice(0, 30);
  const arrived = async (path: string) =>
    (
      (await (await request.get(`${FAKE_SLACK}/received`)).json()) as Array<{
        path: string;
        payload: Record<string, unknown>;
      }>
    ).filter((r) => r.path === path);

  // The owner's own way to be reached, used at once when paged.
  await open(page, "/app/account/paging");
  await expectNoOverflow(page, "your notifications");
  await main.getByRole("button", { name: "+ Pushover" }).click();
  await main.getByLabel("Application token", { exact: true }).fill(app);
  await main.getByLabel("User key", { exact: true }).fill(user);
  await main.getByRole("button", { name: "Add", exact: true }).click();
  await expect(main.getByText("Added.")).toBeVisible();
  const wayName = `Pushover, user key ending ${user.slice(-4)}`;
  await expect(
    main
      .locator("li", { has: page.getByRole("button", { name: "Send a test" }) })
      .filter({ hasText: wayName }),
  ).toBeVisible();
  await main.getByRole("button", { name: "Add rule" }).click();
  await main
    .getByLabel("Way", { exact: true })
    .last()
    .selectOption({ label: wayName });
  await main
    .getByLabel("When", { exact: true })
    .last()
    .selectOption({ label: "At once" });
  const rules = main.locator("form", {
    has: page.getByRole("button", { name: "Add rule" }),
  });
  await rules.getByRole("button", { name: "Save", exact: true }).click();
  await expect(rules.getByText("Saved.")).toBeVisible();
  await expectNoOverflow(page, "your notifications with a way and a rule");
  // The phone run finds the desktop run's link already made.
  const make = main.getByRole("button", { name: "Make a link" });
  if (await make.isVisible()) await make.click();
  const feed = (
    await main.getByText(/\/api\/oncall\/[\w-]+\.ics$/).textContent()
  )?.trim();
  const ics = await request.get(feed!);
  expect(ics.status()).toBe(200);
  expect(ics.headers()["content-type"]).toContain("text/calendar");

  // A schedule with the owner on call.
  await open(page, "/app/on-call/schedules");
  await main.getByLabel("Name").fill(`Primary ${tag}`);
  await main.getByRole("button", { name: "Add schedule" }).click();
  await page.waitForURL(/\/on-call\/schedules\/[\w-]+$/);
  await expectNoOverflow(page, "a new schedule");
  const rotation = main.locator("form", {
    has: page.getByRole("button", { name: "Add rotation" }),
  });
  await rotation.getByLabel("Name").fill("Weekly");
  await rotation.getByLabel("Add someone").selectOption({ index: 1 });
  await rotation.getByLabel("Starts").fill("2026-01-05T09:00");
  await rotation.getByRole("button", { name: "Add rotation" }).click();
  await expect(main.getByText(/is on call now/)).toBeVisible();
  // Saved, the rotation is one line, its form behind Edit.
  await expect(main.getByText(/a week each|turns of a week/)).toBeVisible();
  await main.getByRole("button", { name: "Edit" }).first().click();
  await expect(
    main.getByRole("button", { name: "Save rotation" }),
  ).toBeVisible();
  const cover = main.locator("form", {
    has: page.getByRole("button", { name: "Add override" }),
  });
  await cover.getByRole("button", { name: "Add override" }).click();
  await expect(cover.getByText("Added.")).toBeVisible();
  await expectNoOverflow(page, "a schedule with a rotation and an override");

  // A policy that pages whoever the schedule has on call.
  await open(page, "/app/on-call/escalation");
  await main.getByLabel("Name").fill(`Production ${tag}`);
  await main.getByRole("button", { name: "Add policy" }).click();
  await page.waitForURL(/\/on-call\/escalation\/[\w-]+$/);
  await main
    .getByLabel("Add to level 1")
    .selectOption({ label: `Primary ${tag}` });
  await main.getByRole("button", { name: "Save", exact: true }).click();
  await expect(main.getByText("Saved.")).toBeVisible();
  await expectNoOverflow(page, "an escalation policy");

  // The page's alerts follow it.
  await open(page, "/app/p1/settings/alerts");
  const escalation = main.locator("form", {
    has: page.getByLabel("Escalation policy"),
  });
  await escalation
    .getByLabel("Escalation policy")
    .selectOption({ label: `Production ${tag}` });
  await escalation.getByRole("button", { name: "Save" }).click();
  await expect(escalation.getByText("Saved.")).toBeVisible();

  // An alert from a sender pages the owner on their Pushover.
  await open(page, "/app/p1/alerts/sources");
  await page.getByLabel("Name").fill(`Pager ${tag}`);
  await page.getByRole("button", { name: "Add source" }).click();
  await page.waitForURL(/\/alerts\/sources\/[\w-]+$/);
  const key = (
    await page
      .locator("code")
      .filter({ hasText: /^[0-9a-f]{32}$/ })
      .first()
      .textContent()
  )?.trim();
  const summary = `Disk full ${tag} ${stamp}`;
  const sent = await page.request.post("/api/intake/pagerduty/v2/enqueue", {
    data: {
      routing_key: key,
      event_action: "trigger",
      payload: { summary, source: "db1", severity: "critical" },
    },
  });
  expect(sent.status()).toBe(202);
  await expect
    .poll(async () =>
      (await arrived(`/pushover/${user}`)).map((r) => r.payload.title),
    )
    .toContainEqual(expect.stringContaining(summary));
  const paged = (await arrived(`/pushover/${user}`)).find((r) =>
    String(r.payload.title).includes(summary),
  )!;
  expect(paged.payload).toMatchObject({ priority: "2" });
  expect(String(paged.payload.message)).toContain(
    `Paged through Production ${tag}, level 1 of 1.`,
  );

  await open(page, "/app/p1/alerts");
  await page.getByRole("link", { name: new RegExp(summary) }).click();
  await page.waitForURL(/\/alerts\/[\w-]+$/);
  await expect(
    page.getByText(`Paging through Production ${tag}, level 1 of 1`),
  ).toBeVisible();
  await page.getByRole("button", { name: "Resolve" }).click();
  await expect(
    page.getByText("Resolved", { exact: true }).first(),
  ).toBeVisible();

  // The page goes back to paging nobody, for the journeys after this one.
  await open(page, "/app/p1/settings/alerts");
  await escalation
    .getByLabel("Escalation policy")
    .selectOption({ label: "None" });
  await escalation.getByRole("button", { name: "Save" }).click();
  await expect(escalation.getByText("Saved.")).toBeVisible();
});

test("PagerDuty's schedules, policies and services come across with their keys", async ({
  page,
}) => {
  const main = page.locator("main");
  await open(page, "/app/on-call/import");
  await expectNoOverflow(page, "the import form");
  await main.getByLabel("Read-only API key").fill("journey-pd-key");
  await main.getByRole("button", { name: "Preview" }).click();
  await expect(main.getByText("The import makes")).toBeVisible();
  await expect(main.getByText("1 person matched by email.")).toBeVisible();
  await expect(main.getByText("Checkout API")).toBeVisible();
  await expect(main.getByText(/keeps its key/)).toBeVisible();
  await expect(
    main.getByText(/dana@elsewhere.example is not in the team/),
  ).toBeVisible();
  await expectNoOverflow(page, "an import's preview");
  await main.getByRole("button", { name: "Import", exact: true }).click();
  await expect(main.getByText("Change these in each tool")).toBeVisible();
  await expect(main.getByText(/\/v2\/enqueue$/).first()).toBeVisible();
  await expectNoOverflow(page, "an import's checklist");
  await main.getByRole("link", { name: "Primary" }).last().click();
  await page.waitForURL(/\/on-call\/schedules\/[\w-]+$/);
  await expect(main.getByText(/turns of a week/)).toBeVisible();
});

test("an alert's Acknowledge button in Slack acknowledges it", async ({
  page,
  request,
}, info) => {
  const tag = info.project.name;
  const stamp = Date.now();
  // A channel connected through StatOSS's own app, ticked for the page.
  await open(page, "/app/p1/settings/alerts");
  await page.getByRole("button", { name: "+ Slack" }).click();
  await page.getByRole("button", { name: "Connect Slack" }).click();
  await page.waitForURL(/\/app\/p1\/settings\/alerts\?slack=connected/);

  await open(page, "/app/p1/alerts/sources");
  await page.getByLabel("Name").fill(`Slack ${tag}`);
  await page.getByRole("button", { name: "Add source" }).click();
  await page.waitForURL(/\/alerts\/sources\/[\w-]+$/);
  const key = (
    await page
      .locator("code")
      .filter({ hasText: /^[0-9a-f]{32}$/ })
      .first()
      .textContent()
  )?.trim();
  const summary = `Queue backlog ${tag} ${stamp}`;
  const sent = await page.request.post("/api/intake/pagerduty/v2/enqueue", {
    data: {
      routing_key: key,
      event_action: "trigger",
      payload: { summary, source: "queue", severity: "critical" },
    },
  });
  expect(sent.status()).toBe(202);

  type Posted = { path: string; payload: Record<string, unknown> };
  const posted = async () =>
    (
      (await (await request.get(`${FAKE_SLACK}/received`)).json()) as Posted[]
    ).filter((r) => JSON.stringify(r.payload).includes(summary));
  await expect.poll(async () => (await posted()).length).toBeGreaterThan(0);
  const message = (await posted()).find((r) => r.payload.blocks)!.payload as {
    text: string;
    blocks: Array<{
      block_id: string;
      elements?: Array<{ action_id: string; value?: string }>;
    }>;
  };
  const ack = message.blocks
    .find((b) => b.block_id === "statoss-actions")!
    .elements!.find((e) => e.action_id === "acknowledge")!;

  // Slack's request when the button is pressed, signed as Slack signs it.
  const responseUrl = `${FAKE_SLACK}/hooks/responses/${tag}-${stamp}`;
  const body = new URLSearchParams({
    payload: JSON.stringify({
      type: "block_actions",
      user: { id: "U1", username: "ines", name: "Ines" },
      actions: [{ action_id: "acknowledge", value: ack.value }],
      response_url: responseUrl,
      message,
    }),
  }).toString();
  const ts = String(Math.floor(Date.now() / 1000));
  const signature = `v0=${createHmac("sha256", "journeys-slack-secret")
    .update(`v0:${ts}:${body}`)
    .digest("hex")}`;
  const pressed = await request.post("/api/slack/interact", {
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "x-slack-request-timestamp": ts,
      "x-slack-signature": signature,
    },
    data: body,
  });
  expect(pressed.status()).toBe(200);
  await expect
    .poll(async () =>
      JSON.stringify(
        (
          (await (
            await request.get(`${FAKE_SLACK}/received`)
          ).json()) as Posted[]
        ).find((r) => r.path === new URL(responseUrl).pathname)?.payload ?? {},
      ),
    )
    .toContain("Acknowledged by Ines in Slack.");

  await open(page, "/app/p1/alerts");
  await page.getByRole("link", { name: new RegExp(summary) }).click();
  await page.waitForURL(/\/alerts\/[\w-]+$/);
  await expect(
    page.getByText(/Acknowledged by Ines in Slack/).first(),
  ).toBeVisible();
});

test("a source groups alerts that come close together, and an alert is snoozed", async ({
  page,
}, info) => {
  const tag = info.project.name;
  const stamp = Date.now();
  const main = page.locator("main");
  await open(page, "/app/p1/alerts/sources");
  await page.getByLabel("Name").fill(`Grouped ${tag}`);
  await page.getByRole("button", { name: "Add source" }).click();
  await page.waitForURL(/\/alerts\/sources\/[\w-]+$/);
  const key = (
    await page
      .locator("code")
      .filter({ hasText: /^[0-9a-f]{32}$/ })
      .first()
      .textContent()
  )?.trim();
  await main
    .getByLabel("Group alerts that arrive within")
    .selectOption({ label: "5 minutes" });
  await main.getByRole("button", { name: "Save", exact: true }).click();
  await expect(main.getByText("Saved.")).toBeVisible();

  const first = `Web down ${tag} ${stamp}`;
  const second = `API down ${tag} ${stamp}`;
  for (const summary of [first, second]) {
    const sent = await page.request.post("/api/intake/pagerduty/v2/enqueue", {
      data: {
        routing_key: key,
        event_action: "trigger",
        payload: { summary, source: "web1", severity: "critical" },
      },
    });
    expect(sent.status()).toBe(202);
  }

  // The second is listed under the first, not on its own.
  await open(page, "/app/p1/alerts");
  const row = main.locator("li", { hasText: first });
  await expect(row.getByText("+1 grouped")).toBeVisible();
  await expect(
    main.getByRole("link", { name: new RegExp(second) }),
  ).toHaveCount(0);
  await row.getByRole("link", { name: new RegExp(first) }).click();
  await page.waitForURL(/\/alerts\/[\w-]+$/);
  await expect(main.getByRole("heading", { name: "Grouped" })).toBeVisible();
  await expect(
    main.getByRole("link", { name: new RegExp(second) }),
  ).toBeVisible();

  // Snoozed, the group goes quiet with it.
  await main.getByRole("button", { name: "Snooze for 4 hours" }).click();
  // The chip, and the timeline's entry under it.
  await expect(
    main.getByText("Snoozed", { exact: true }).first(),
  ).toBeVisible();
  await expect(main.getByText(/Snoozed by .* until/)).toBeVisible();
  await expectNoOverflow(page, "a snoozed alert with a group");
  await main.getByRole("link", { name: new RegExp(second) }).click();
  await expect(main.getByText(/Grouped into/)).toBeVisible();
  await expect(
    main.getByText("Snoozed", { exact: true }).first(),
  ).toBeVisible();

  await open(page, "/app/on-call/load");
  await expectNoOverflow(page, "on-call load");
  await expect(
    main.locator("tr", { hasText: `Grouped ${tag}` }).first(),
  ).toBeVisible();
});

test("someone asks for cover, and a schedule keeps a Slack user group", async ({
  page,
  request,
}, info) => {
  const tag = info.project.name;
  const main = page.locator("main");
  await open(page, "/app/on-call/schedules");
  await main.getByLabel("Name").fill(`Cover ${tag}`);
  await main.getByRole("button", { name: "Add schedule" }).click();
  await page.waitForURL(/\/on-call\/schedules\/[\w-]+$/);
  const rotation = main.locator("form", {
    has: page.getByRole("button", { name: "Add rotation" }),
  });
  await rotation.getByLabel("Name").fill("Weekly");
  await rotation.getByLabel("Add someone").selectOption({ index: 1 });
  await rotation.getByLabel("Starts").fill("2026-01-05T09:00");
  await rotation.getByRole("button", { name: "Add rotation" }).click();
  await expect(main.getByText(/is on call now/)).toBeVisible();

  const ask = main.locator("form", {
    has: page.getByRole("button", { name: "Ask for cover" }),
  });
  await ask.getByLabel("Note").fill("Dentist");
  await ask.getByRole("button", { name: "Ask for cover" }).click();
  await expect(ask.getByText(/Asked\./)).toBeVisible();
  const asked = main.locator("li", { hasText: "Dentist" });
  // Their own request: withdrawn, not taken.
  await expect(
    asked.getByRole("button", { name: "Take the shift" }),
  ).toHaveCount(0);
  await expectNoOverflow(page, "a schedule with a cover request");
  await asked.getByRole("button", { name: "Withdraw" }).click();
  await expect(main.getByText("Dentist")).toHaveCount(0);

  // Slack for user groups: the stand-in installs the bot at once. The
  // phone run finds the workspace the desktop run connected.
  const connect = main.getByRole("link", {
    name: "Connect Slack for user groups",
  });
  if (await connect.isVisible()) {
    await connect.click();
    await page.waitForURL(/slack=connected/);
    await expect(main.getByText("Slack connected.")).toBeVisible();
  }
  const handle = `oncall-${tag}`;
  const group = main.locator("form", {
    has: page.getByLabel("User group handle"),
  });
  await group.getByLabel("User group handle").fill(handle);
  await group.getByRole("button", { name: "Link group" }).click();
  await expect(group.getByText("Linked.")).toBeVisible();
  await expect(
    main.getByText(new RegExp(`@${handle} in Acme holds whoever is on call`)),
  ).toBeVisible();
  await expectNoOverflow(page, "a schedule with a Slack user group");
  const groups = (await (
    await request.get(`${FAKE_SLACK}/usergroups`)
  ).json()) as Array<{ handle: string; users: string[] }>;
  expect(groups.find((g) => g.handle === handle)?.users).toEqual(["UOWNER"]);
});
