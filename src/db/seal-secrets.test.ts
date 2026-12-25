import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { alertDestination, monitor, subscriber } from "@/db/schema";
import { addDestination } from "@/lib/alert-destinations";
import { forgetSecretsKeys } from "@/lib/secrets";
import { addSubscriber, addWebhookSubscriber } from "@/lib/subscribers";
import { testDb } from "@/lib/test-db";
import { checkSecretsKey, SEALED, sealStoredSecrets } from "./seal-secrets";

const raw = (
  sqlite: ReturnType<typeof testDb>["sqlite"],
  query: string,
): unknown[] => sqlite.prepare(query).raw().all().flat();

const key = () => randomBytes(32).toString("base64");
const LOOKS_SEALED = "sealed:v1:0badc0de:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

afterEach(() => {
  vi.unstubAllEnvs();
  forgetSecretsKeys();
});

describe("secrets at rest", () => {
  it("are sealed in the file and plain when read", () => {
    const { sqlite, db } = testDb();
    db.update(monitor)
      .set({ headers: "Authorization: Bearer abc", body: '{"k":1}' })
      .run();
    addDestination(
      db,
      "u1",
      { kind: "webhook", target: "https://x.test/h?key=1" },
      0,
    );
    addWebhookSubscriber(db, "p1", "https://y.test/hook", [], 0);

    const stored = [
      ...raw(sqlite, "SELECT headers, body FROM monitor"),
      ...raw(sqlite, "SELECT target, secret FROM alert_destination"),
      ...raw(sqlite, "SELECT email, secret FROM subscriber"),
    ];
    expect(stored).toHaveLength(6);
    for (const value of stored) expect(value).toMatch(/^sealed:v1:/);

    expect(db.select().from(monitor).get()).toMatchObject({
      headers: "Authorization: Bearer abc",
      body: '{"k":1}',
    });
    expect(db.select().from(alertDestination).get()?.target).toBe(
      "https://x.test/h?key=1",
    );
  });

  it("hold a Telegram bot's and a Pushover application's token sealed", () => {
    const { sqlite, db } = testDb();
    const bot = "110201543:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw";
    const app = "azGDORePK8gMaC0QOYAMyEEuzJnyUi";
    addDestination(
      db,
      "u1",
      { kind: "telegram", target: "-1001234567890", secret: bot },
      0,
    );
    addDestination(
      db,
      "u1",
      {
        kind: "pushover",
        target: "uQiRzpo4DXghDmr9QzzfQu27cmVRsG",
        secret: app,
      },
      0,
    );
    const stored = raw(sqlite, "SELECT target, secret FROM alert_destination");
    expect(stored).toHaveLength(4);
    for (const value of stored) expect(value).toMatch(/^sealed:v1:/);
    expect(
      db
        .select()
        .from(alertDestination)
        .all()
        .map((d) => d.secret),
    ).toEqual([bot, app]);
  });

  it("still find the same destination", () => {
    const { db } = testDb();
    const input = { kind: "email" as const, target: "Ops@x.test" };
    expect(addDestination(db, "u1", input, 0).created).toBe(true);
    expect(
      addDestination(db, "u1", { ...input, target: "ops@X.test " }, 0).created,
    ).toBe(false);
  });

  it("read back as typed when they only look sealed", () => {
    const { db } = testDb();
    db.update(monitor).set({ body: LOOKS_SEALED }).run();
    expect(db.select().from(monitor).get()?.body).toBe(LOOKS_SEALED);
    // Anyone can sign up to a page, with any address that has an @.
    const address = `${LOOKS_SEALED}@x.test`.toLowerCase();
    addSubscriber(db, "p1", address, 0);
    expect(db.select().from(subscriber).get()?.email).toBe(address);
  });

  it("stored before sealing began are all sealed at the first start, and later only plain ones", () => {
    const { sqlite, db } = testDb();
    sqlite.exec(`
      DELETE FROM secrets_check;
      UPDATE monitor SET headers = 'X-Key: 1', body = '${LOOKS_SEALED}';
      INSERT INTO alert_destination (id, user_id, kind, target, secret, eu, created_at)
        VALUES ('d1', 'u1', 'ntfy', 'https://ntfy.sh/t', 'tk', 0, 0);
      INSERT INTO subscriber (id, page_id, kind, email, token, secret, created_at) VALUES
        ('s1', 'p1', 'email', 'a@x.test', 't1', NULL, 0),
        ('s2', 'p1', 'webhook', 'https://y.test/hook', 't2', 'ws', 0),
        ('s3', 'p1', 'slack', 'https://hooks.slack.com/a', 't3', NULL, 0);
    `);
    expect(sealStoredSecrets(sqlite)).toBe(7);
    expect(sealStoredSecrets(sqlite)).toBe(0);
    expect(raw(sqlite, "SELECT email FROM subscriber ORDER BY id")).toEqual([
      "a@x.test",
      expect.stringMatching(/^sealed:v1:/),
      expect.stringMatching(/^sealed:v1:/),
    ]);
    expect(db.select().from(monitor).get()).toMatchObject({
      headers: "X-Key: 1",
      body: LOOKS_SEALED,
    });
    expect(db.select().from(alertDestination).get()).toMatchObject({
      target: "https://ntfy.sh/t",
      secret: "tk",
    });
  });

  it("stop the start when the key is not the database's", () => {
    vi.stubEnv("SECRETS_KEY", key());
    const { sqlite } = testDb();
    forgetSecretsKeys();
    vi.stubEnv("SECRETS_KEY", key());
    expect(() => sealStoredSecrets(sqlite)).toThrow(/does not open/);
    expect(() => checkSecretsKey(sqlite)).toThrow(/does not open/);
  });

  it("are sealed again under a new key, after which the old one can go", () => {
    const first = key();
    vi.stubEnv("SECRETS_KEY", first);
    const { sqlite, db } = testDb();
    db.update(monitor).set({ headers: "X-Key: 1" }).run();
    addWebhookSubscriber(db, "p1", "https://y.test/hook", [], 0);
    const before = raw(sqlite, "SELECT headers FROM monitor")[0] as string;

    const second = key();
    forgetSecretsKeys();
    vi.stubEnv("SECRETS_KEY", second);
    vi.stubEnv("SECRETS_KEY_OLD", first);
    // The monitor's headers, the subscriber's URL and secret.
    expect(sealStoredSecrets(sqlite)).toBe(3);
    expect(sealStoredSecrets(sqlite)).toBe(0);
    const after = raw(sqlite, "SELECT headers FROM monitor")[0] as string;
    expect(after.split(":")[2]).not.toBe(before.split(":")[2]);

    forgetSecretsKeys();
    vi.stubEnv("SECRETS_KEY_OLD", "");
    checkSecretsKey(sqlite);
    expect(db.select().from(monitor).get()?.headers).toBe("X-Key: 1");
    expect(db.select().from(subscriber).get()?.email).toBe(
      "https://y.test/hook",
    );
  });
});

describe("the list of sealed columns", () => {
  it("names every sealedText column in the schema, so a new key reaches them all", () => {
    const schema = readFileSync(join(__dirname, "schema.ts"), "utf8");
    const found: string[] = [];
    // Each table's block runs from its sqliteTable("name" to the next one.
    const blocks = schema.split(/sqliteTable\(\s*"/).slice(1);
    for (const block of blocks) {
      const table = block.slice(0, block.indexOf('"'));
      for (const m of block.matchAll(/sealedText\("([a-z_]+)"\)/g))
        found.push(`${table}.${m[1]}`);
    }
    expect(found.length).toBeGreaterThan(5);
    const listed = new Set(SEALED.map((c) => `${c.table}.${c.column}`));
    expect(found.filter((c) => !listed.has(c))).toEqual([]);
  });
});
