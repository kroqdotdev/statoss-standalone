import { readFileSync } from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDb } from "@/db";
import {
  alertDestination,
  incident,
  incidentMonitor,
  maintenanceSeries,
  monitor,
  pageAlertDestination,
  statusPage,
  user,
} from "@/db/schema";
import { adminAddresses } from "../admin";
import { getState, insertCheck } from "../checks";
import { verifyPassword } from "../page-access";
import { getAsset } from "../page-assets";
import { createStatusPage } from "../page-ops";
import { serverLimits } from "../server-limits";
import { snapshotDb } from "../test-db";
import { endFinishedSeries } from "./maintenance";
import { isProvisioned, provisionedIds } from "./marks";
import { checkConfig } from "./schema";
import { expandEnv, readYaml, settingsIn } from "./source";
import { applyConfig } from "./index";

const FIXTURES = join(__dirname, "fixtures");
const NOW = Date.parse("2026-10-10T12:00:00Z");
const DAY = 24 * 60 * 60 * 1000;

type Opened = ReturnType<typeof openDb>;
let open: Opened;
const ENV = { ...process.env };

beforeEach(() => {
  open = openDb(":memory:");
  process.env.SMTP_PASS = "x";
});
afterEach(() => {
  open.sqlite.close();
  process.env = { ...ENV };
  delete (globalThis as { __statossFromFile?: unknown }).__statossFromFile;
});

function read(text: string, env: Record<string, string> = {}) {
  return checkConfig(readYaml(expandEnv(text, env), "config.yaml"));
}

async function apply(text: string, now = NOW, env = {}) {
  const warnings: string[] = [];
  const { config } = read(text, env);
  const done = await applyConfig(open, config, {
    path: join(FIXTURES, "config.yaml"),
    now,
    warn: (m) => warnings.push(m),
  });
  return { ...done, warnings };
}

/**
 * The tables of a snapshot that have rows, for a readable difference.
 * Every seal of one secret differs, so they are left out.
 */
const tables = (snapshot: string) =>
  Object.fromEntries(
    (
      JSON.parse(snapshot.replace(/sealed:v1:[\w+/=:]+/g, "sealed")) as Array<
        [string, string[]]
      >
    ).filter(([, rows]) => rows.length > 0),
  );

const monitors = () => open.db.select().from(monitor).all();
const pages = () => open.db.select().from(statusPage).all();
const named = (name: string) => monitors().find((m) => m.name === name)!;

const SITE = (rest: string) => `
sites:
  - name: example.com
    host: status.example.com
${rest}`;
const TWO = SITE(`    monitors:
      - { name: A, url: "https://a.example.com" }
      - { name: B, url: "https://b.example.com" }
`);

describe("the old example file", () => {
  it("makes its page, monitors and alerts", async () => {
    const text = readFileSync(join(FIXTURES, "config.example.yaml"), "utf8");
    expect(read(text).warnings).toEqual([]);
    const { warnings } = await apply(text);
    // The account nobody had yet.
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("reset-password");
    const [page] = pages();
    expect(page).toMatchObject({
      name: "example.com",
      slug: "status-example-com",
      customDomain: "status.example.com",
      alertsEnabled: true,
      alertOwnerEmail: false,
      isPrivate: false,
    });
    expect(monitors().map((m) => [m.name, m.groupName, m.position])).toEqual([
      ["Main site", "Web", 0],
      ["API health", "API", 1],
    ]);
    expect(named("API health").keyword).toBe('"status":"ok"');
    const [to] = open.db.select().from(alertDestination).all();
    expect(to).toMatchObject({ kind: "email", target: "alerts@example.com" });
    expect(to.confirmedAt).not.toBeNull();
    expect(process.env.SMTP_HOST).toBe("smtp.example.com");
  });
});

describe("every documented key", () => {
  const text = readFileSync(join(FIXTURES, "full.yaml"), "utf8");
  const env = { WEBHOOK_SECRET: "shh", STATUS_PASSWORD: "open sesame" };

  it("is known", () => {
    expect(read(text, env).warnings).toEqual([]);
  });

  it("reaches the database", async () => {
    const { warnings } = await apply(text, NOW, env);
    expect(warnings.filter((w) => !w.includes("reset-password"))).toEqual([
      expect.stringContaining("alerts.updates is not used"),
      expect.stringContaining('description of "Mobile app"'),
    ]);
    const [page, second] = pages();
    expect(page).toMatchObject({
      accent: "#6d2a7a",
      theme: "dark",
      supportUrl: "mailto:help@example.com",
      timezone: "Europe/Copenhagen",
      noindex: true,
      defaultRange: "7d",
      foldGroups: true,
      embedKey: "embed-key-1",
      uptimeTarget: 99.9,
      repeatAlertMinutes: 15,
    });
    expect(verifyPassword("open sesame", page.passwordHash!)).toBe(true);
    expect(getAsset(page.id, "logo", open.db)?.contentType).toBe(
      "image/svg+xml",
    );
    expect(second).toMatchObject({ alertsEnabled: false });
    expect(named("Home").pageId).toBe(second.id);

    expect(named("Main site").intervalSeconds).toBe(300);
    expect(named("API health")).toMatchObject({
      method: "POST",
      headers: '{"Accept":"application/json"}',
      body: '{"ping": true}',
      expectStatus: 201,
      keywordMode: "absent",
    });
    expect(named("Database")).toMatchObject({
      type: "tcp",
      url: "db.example.com",
      port: 5432,
    });
    expect(named("Mail records")).toMatchObject({
      dnsType: "MX",
      dnsExpect: "mail.example.com",
    });
    expect(named("Certificate")).toMatchObject({ port: 443, warnDays: 14 });
    expect(named("Domain").warnDays).toBe(20);
    expect(named("Nightly backup")).toMatchObject({
      heartbeatToken: "backup-token-1",
      heartbeatPeriodSeconds: 86400,
      heartbeatGraceSeconds: 86400,
    });
    expect(getState(open.sqlite, named("Mobile app").id)?.status).toBe("up");
    expect(getState(open.sqlite, named("Card payments").id)?.status).toBe(
      "slow",
    );
    expect(named("GitHub Actions")).toMatchObject({
      vendorUrl: "https://www.githubstatus.com",
      vendorComponent: "Actions",
    });

    const kinds = open.db.select().from(alertDestination).all();
    expect(kinds).toHaveLength(11);
    expect(kinds.find((d) => d.kind === "webhook")?.secret).toBe("shh");
    expect(kinds.find((d) => d.kind === "opsgenie")?.eu).toBe(true);
    const ticks = open.db.select().from(pageAlertDestination).all();
    expect(ticks).toHaveLength(11);
    expect(new Set(ticks.map((t) => t.pageId))).toEqual(new Set([page.id]));
  });

  it("writes maintenance under its old ids and stops at until", async () => {
    await apply(text, NOW, env);
    const windows = open.db.select().from(incident).all();
    expect(windows.map((w) => [w.id, w.status])).toEqual([
      ["maintenance-2026-09-20-0100-database-upgrade", "completed"],
      ["maintenance-2026-10-04-0000-backups", "completed"],
      ["maintenance-2026-10-11-0000-backups", "scheduled"],
    ]);
    expect(
      open.db
        .select()
        .from(incidentMonitor)
        .all()
        .map((l) => l.monitorId),
    ).toEqual([named("API health").id]);
    const series = () => open.db.select().from(maintenanceSeries).get()!;
    expect(series().stoppedAt).toBeNull();
    // The one on the 18th is planned; the next is past the 20th.
    await apply(text, NOW + 2 * DAY, env);
    expect(open.db.select().from(incident).all()).toHaveLength(4);
    expect(series().stoppedAt).not.toBeNull();
  });

  it("changes nothing when applied again", async () => {
    await apply(text, NOW, env);
    const ignore = { provisioned: ["updated_at"] };
    const before = snapshotDb(open.sqlite, ignore);
    await apply(text, NOW + 1000, env);
    expect(tables(snapshotDb(open.sqlite, ignore))).toEqual(tables(before));
  });
});

describe("a changed file", () => {
  it("archives a monitor that leaves and brings it back with its history", async () => {
    await apply(TWO);
    const b = named("B");
    insertCheck(open.sqlite, {
      monitorId: b.id,
      ts: NOW,
      ok: 1,
      statusCode: 200,
      latencyMs: 5,
      error: null,
    });
    await apply(TWO.replace(/.*name: B.*\n/, ""), NOW + 1);
    expect(named("B").archivedAt).not.toBeNull();
    expect(provisionedIds(open.db, "monitor").has(b.id)).toBe(false);
    await apply(TWO, NOW + 2);
    expect(named("B")).toMatchObject({ id: b.id, archivedAt: null });
    expect(
      open.sqlite.prepare("SELECT COUNT(*) FROM check_result").pluck().get(),
    ).toBe(1);
  });

  it("keeps a monitor whose name alone changes", async () => {
    await apply(TWO);
    const { id } = named("B");
    await apply(TWO.replace("name: B", "name: Renamed"), NOW + 1);
    expect(named("Renamed").id).toBe(id);
    expect(monitors()).toHaveLength(2);
  });

  it("moves a heartbeat token between monitors", async () => {
    const beats = (a: string, b: string) =>
      SITE(`    monitors:
      - { name: A, type: heartbeat, token: ${a} }
      - { name: B, type: heartbeat, token: ${b} }
`);
    await apply(beats("token-one", "token-two"));
    await apply(beats("token-two", "token-one"), NOW + 1);
    expect(named("A").heartbeatToken).toBe("token-two");
  });

  it("puts a dropped key back to its default and leaves the others", async () => {
    await apply(SITE("    theme: dark\n    accent: '#112233'\n"));
    const [page] = pages();
    open.db
      .update(statusPage)
      .set({ description: "From the dashboard" })
      .where(eq(statusPage.id, page.id))
      .run();
    await apply(SITE("    accent: '#112233'\n"), NOW + 1);
    expect(pages()[0]).toMatchObject({
      theme: "auto",
      accent: "#112233",
      description: "From the dashboard",
    });
  });

  it("closes a page that leaves and opens it when it is back", async () => {
    const both = `${TWO}  - name: other
    host: status.other.example
    password: a password
`;
    await apply(both);
    const id = pages().find((p) => p.name === "other")!.id;
    const other = () => pages().find((p) => p.id === id)!;
    await apply(TWO, NOW + 1);
    expect(other()).toMatchObject({ isPrivate: true, customDomain: null });
    expect(isProvisioned(open.db, "page", id)).toBe(false);
    await apply(both, NOW + 2);
    expect(other()).toMatchObject({
      isPrivate: false,
      customDomain: "status.other.example",
    });
    expect(other().passwordHash).not.toBeNull();
  });

  it("keeps a page whose host changes", async () => {
    await apply(TWO);
    const [{ id }] = pages();
    await apply(TWO.replace("status.example.com", "new.example.com"), NOW + 1);
    expect(pages()).toHaveLength(1);
    expect(pages()[0]).toMatchObject({ id, customDomain: "new.example.com" });
  });

  it("drops a planned window and ends one that is on", async () => {
    const at = (h: number) => new Date(NOW + h * 3600_000).toISOString();
    await apply(
      SITE(`    maintenance:
      - { title: On, start: ${at(-1)}, end: ${at(1)} }
      - { title: Ahead, start: ${at(5)}, end: ${at(6)} }
`),
    );
    expect(open.db.select().from(incident).all()).toHaveLength(2);
    await apply(SITE("    monitors: []\n"), NOW + 1);
    const left = open.db.select().from(incident).all();
    expect(left).toHaveLength(1);
    expect(left[0]).toMatchObject({ title: "On", resolvedAt: NOW + 1 });
  });
});

describe("what the dashboard made", () => {
  it("is never touched", async () => {
    await apply(TWO);
    const [page] = pages();
    const own = createStatusPage(
      open.db,
      page.userId,
      serverLimits(),
      { name: "By hand", slug: "by-hand" },
      NOW,
    );
    if ("error" in own) throw new Error(own.error);
    open.db
      .insert(monitor)
      .values({
        id: "mine",
        pageId: page.id,
        name: "Mine",
        url: "https://mine.example.com",
      })
      .run();
    open.db
      .insert(alertDestination)
      .values({
        id: "d1",
        userId: page.userId,
        kind: "email",
        target: "me@example.com",
      })
      .run();
    const mine = () => [
      open.db
        .select()
        .from(statusPage)
        .where(eq(statusPage.id, own.page.id))
        .get(),
      open.db.select().from(monitor).where(eq(monitor.id, "mine")).get(),
      open.db.select().from(alertDestination).all(),
    ];
    const before = mine();
    await apply(TWO.replace(/.*name: B.*\n/, ""), NOW + 1);
    expect(mine()).toEqual(before);
    expect(isProvisioned(open.db, "monitor", "mine")).toBe(false);
  });
});

describe("a broken file", () => {
  it("is refused for CSS and links the dashboard would not take", async () => {
    const page = (extra: string) => `${TWO}    ${extra}\n`;
    await apply(
      page('footerLinks: [{ label: Site, url: "https://example.com" }]'),
    );
    for (const bad of [
      'customCss: "a{} </style>"',
      'footerLinks: [{ label: Bad, url: "javascript:alert(1)" }]',
    ])
      await expect(apply(page(bad), NOW + 1), bad).rejects.toThrow();
  });

  it("is refused whole", async () => {
    await apply(TWO);
    const before = snapshotDb(open.sqlite);
    for (const bad of [
      "",
      "just words",
      TWO.replace("https://b.example.com", "not an address"),
      TWO.replace("name: B", "name: A"),
      `${TWO}\n  bad indent: [`,
    ])
      await expect(apply(bad, NOW + 1)).rejects.toThrow();
    expect(snapshotDb(open.sqlite)).toBe(before);
  });

  it("rolls back when the mistake shows only on the way", async () => {
    await apply(TWO);
    const own = createStatusPage(
      open.db,
      pages()[0].userId,
      serverLimits(),
      { name: "By hand", slug: "by-hand" },
      NOW,
    );
    expect("error" in own).toBe(false);
    const before = snapshotDb(open.sqlite);
    await expect(
      apply(
        `${TWO.replace(/.*name: A.*\n/, "")}  - { name: X, slug: by-hand }\n`,
        NOW + 1,
      ),
    ).rejects.toThrow(/by-hand/);
    expect(snapshotDb(open.sqlite)).toBe(before);
  });

  it("names the line and never the secret", () => {
    const text = SITE(`    monitors:
      - name: A
        url: https://a.example.com
        port: \${SECRET_PORT}
`);
    expect(() => read(text)).toThrow(/config\.yaml:8: \$\{SECRET_PORT\}/);
    let message = "";
    try {
      read(text, { SECRET_PORT: "hunter2" });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/^config\.yaml:8: sites\.0\.monitors\.0\.port: /);
    expect(message).not.toContain("hunter2");
  });

  it("warns about a key nobody knows, with its line", () => {
    expect(read(`${TWO}    colour: red\n`).warnings).toEqual([
      expect.stringMatching(/^config\.yaml:8: sites\.0\.colour /),
    ]);
  });
});

describe("the first account", () => {
  const ADMIN = `admin: { email: Me@Example.com, password: long enough }\n`;
  const users = () => open.db.select().from(user).all();
  const password = () =>
    open.sqlite.prepare("SELECT password FROM account").pluck().get() as string;

  it("comes from the file and owns the pages", async () => {
    await apply(ADMIN + TWO);
    expect(users()).toMatchObject([
      { email: "me@example.com", emailVerified: true },
    ]);
    expect(pages()[0].userId).toBe(users()[0].id);
    const { verifyPassword: verify } = await import("better-auth/crypto");
    expect(await verify({ hash: password(), password: "long enough" })).toBe(
      true,
    );
  });

  it("comes from the environment without a file", async () => {
    process.env.ADMIN_EMAIL = "env@example.com";
    process.env.ADMIN_PASSWORD = "from the environment";
    await applyConfig(open, null, { now: NOW });
    expect(users().map((u) => u.email)).toEqual(["env@example.com"]);
    expect(password()).toContain(":");
  });

  it("keeps a password changed in the dashboard until the file's changes", async () => {
    await apply(ADMIN + TWO);
    open.sqlite.prepare("UPDATE account SET password = 'mine'").run();
    await apply(ADMIN + TWO, NOW + 1);
    expect(password()).toBe("mine");
    await apply(ADMIN.replace("long enough", "another one") + TWO, NOW + 2);
    expect(password()).not.toBe("mine");
  });

  it("without one is made with no password, then takes the file's address", async () => {
    await apply(TWO);
    expect(users().map((u) => u.email)).toEqual(["admin@statoss.invalid"]);
    expect(password()).toBeUndefined();
    await apply(ADMIN + TWO, NOW + 1);
    expect(users().map((u) => u.email)).toEqual(["me@example.com"]);
    expect(pages()).toHaveLength(1);
  });

  it("uses the account that is there", async () => {
    open.db
      .insert(user)
      .values({ id: "u1", name: "Me", email: "me@example.com" })
      .run();
    await apply(TWO);
    expect(users()).toHaveLength(1);
    expect(pages()[0].userId).toBe("u1");
  });
});

it("ends a series between applies too", async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  await apply(
    SITE(`    maintenance:
      - title: Weekly
        start: 2026-10-05T01:00:00Z
        end: 2026-10-05T02:00:00Z
        repeat: weekly
        until: 2026-10-19
`),
  );
  const series = () => open.db.select().from(maintenanceSeries).get()!;
  endFinishedSeries(open.db, NOW);
  expect(series().stoppedAt).toBeNull();
  open.db
    .update(maintenanceSeries)
    .set({ madeThrough: Date.parse("2026-10-19T01:00:00Z") })
    .run();
  endFinishedSeries(open.db, NOW);
  expect(series().stoppedAt).toBe(NOW);
});

it("reads settings with their variables, and the two old keys", () => {
  process.env.DAYS = "12";
  expect(
    settingsIn(
      "checkIntervalSeconds: 90\nsettings:\n  retentionDays: ${DAYS}\n",
    ),
  ).toEqual({ checkIntervalSeconds: 90, retentionDays: 12 });
  expect(settingsIn("")).toEqual({});
});

it("lists the file's admin beside the first account", async () => {
  open.db
    .insert(user)
    .values({
      id: "u1",
      name: "First",
      email: "first@example.com",
      createdAt: new Date(NOW - DAY),
    })
    .run();
  await apply(`admin: { email: me@example.com }\n${TWO}`);
  expect(adminAddresses(open.db)).toEqual([
    "first@example.com",
    "me@example.com",
  ]);
});
