import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDrizzle, getSqlite, openDb } from "@/db";
import { deploy, incident, incidentUpdate, monitor } from "@/db/schema";
import { getState, insertCheck } from "../checks";
import { applyConfig, applyConfigAtStart } from "../config-file";
import { checkConfig } from "../config-file/schema";
import { readYaml } from "../config-file/source";
import { keepStoredValues, setting } from "../settings";
import { snapshotDb } from "../test-db";
import { importLegacy, isLegacyDb, settleDbPath } from "./index";

const NOW = Date.parse("2026-12-20T12:00:00Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const SCHEMA = readFileSync(
  join(__dirname, "fixtures/schema-0.5.1.sql"),
  "utf8",
);

const CONFIG = `
sites:
  - name: example.com
    host: status.example.com
    monitors:
      - { name: Main site, url: "https://example.com", slowThresholdMs: 1500 }
      - { name: Certificate, type: certificate, host: example.com }
      - { name: Backup, type: heartbeat, token: backup-token, intervalSeconds: 86400 }
    components:
      - { name: Mobile app }
      - { name: GitHub, vendor: "https://www.githubstatus.com" }
`;

let dir: string;
let oldPath: string;
const ENV = { ...process.env };
const globals = globalThis as Record<string, unknown>;

/** A database as 0.5.1 left it: three days of checks and a year of hours. */
function oldDb(path: string, checkDays = 3, hourDays = 365): void {
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.exec(SCHEMA);
  const check = db.prepare(
    "INSERT INTO checks (site, monitor, ts, ok, status_code, latency_ms, error, dns_ms) VALUES (?, ?, ?, ?, ?, ?, ?, 3)",
  );
  const hour = db.prepare(
    "INSERT INTO check_hour VALUES ('example.com', 'Main site', ?, 60, 59, 1, 2, 0, 5900, 59, 90, 180)",
  );
  db.transaction(() => {
    for (let ts = NOW - checkDays * DAY; ts < NOW; ts += MINUTE) {
      const down = ts >= NOW - 2 * HOUR && ts < NOW - HOUR;
      check.run(
        "example.com",
        "Main site",
        ts,
        down ? 0 : 1,
        down ? 503 : 200,
        100,
        down ? "timeout" : null,
      );
    }
    // Two in one millisecond, which the old table took.
    check.run("example.com", "Certificate", NOW - HOUR, 1, null, 5, null);
    check.run("example.com", "Certificate", NOW - HOUR, 1, null, 6, null);
    check.run("example.com", "Gone", NOW - HOUR, 1, 200, 5, null);
    for (let ts = NOW - hourDays * DAY; ts < NOW; ts += HOUR) hour.run(ts);
  })();
  db.exec(`
    INSERT INTO monitor_state VALUES ('example.com', 'Main site', 'slow', 0, 3, ${NOW - 5 * HOUR}, ${NOW - 4 * HOUR}, ${NOW}, NULL);
    INSERT INTO monitor_state VALUES ('example.com', 'Certificate', 'up', 0, 0, ${NOW - DAY}, NULL, ${NOW}, ${NOW + 40 * DAY});
    INSERT INTO heartbeat VALUES ('example.com', 'Backup', ${NOW - 3 * HOUR});
    INSERT INTO deploy (site, version, note, url, at) VALUES ('example.com', 'v1.2.0', 'First', NULL, ${NOW - DAY});
    INSERT INTO deploy (site, version, note, url, at) VALUES ('elsewhere', 'v9', NULL, NULL, ${NOW});
    INSERT INTO auto_incident (site, monitor, started_at, resolved_at, error) VALUES ('example.com', 'Main site', ${NOW - 2 * HOUR}, ${NOW - HOUR}, 'timeout');
    INSERT INTO component_state VALUES ('example.com', 'Mobile app', 'degraded', ${NOW - 9 * DAY});
    INSERT INTO component_state VALUES ('example.com', 'Mobile app', 'operational', ${NOW - 8 * DAY});
    INSERT INTO vendor_state VALUES ('example.com', 'GitHub', 'https://www.githubstatus.com', NULL, 'major', ${NOW - HOUR});
    INSERT INTO notified VALUES ('example.com', 'x', ${NOW});
  `);
  db.close();
}

async function applied(open: ReturnType<typeof openDb>) {
  const { config } = checkConfig(readYaml(CONFIG, "config.yaml"));
  await applyConfig(open, config, { now: NOW });
}

const named = (open: ReturnType<typeof openDb>, name: string) =>
  open.db.select().from(monitor).where(eq(monitor.name, name)).get()!;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "legacy-"));
  oldPath = join(dir, "status.db");
  for (const name of ["CONFIG_PATH", "INCIDENTS_DIR", "LEGACY_DB_PATH"])
    delete process.env[name];
});
afterEach(() => {
  process.env = { ...ENV };
  const held = globals.__statossDb as ReturnType<typeof openDb> | undefined;
  held?.sqlite.close();
  const watch = globals.__statossConfigFile as
    { timer?: NodeJS.Timeout } | undefined;
  clearInterval(watch?.timer);
  delete globals.__statossDb;
  delete globals.__statossConfigFile;
  keepStoredValues([]);
  chmodSync(dir, 0o700);
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("importLegacy", () => {
  it("brings the history to the monitors config.yaml makes", async () => {
    oldDb(oldPath);
    process.env.LEGACY_DB_PATH = oldPath;
    const open = openDb(":memory:");
    await applied(open);
    const hash = () =>
      createHash("sha256").update(readFileSync(oldPath)).digest("hex");
    const before = hash();
    const lines: string[] = [];
    const counts = importLegacy(open.db, open.sqlite, NOW, (m) =>
      lines.push(m),
    );
    expect(hash()).toBe(before);
    expect(counts).toEqual({
      checks: 3 * 24 * 60 + 2,
      // The certificate has checks alone, all in one hour.
      hours: 365 * 24 + 1,
      deploys: 1,
      incidents: 1,
      unmatched: ["elsewhere", "example.com: Gone"],
    });
    expect(lines.at(-1)).toContain("elsewhere, example.com: Gone");

    const main = named(open, "Main site");
    const totals = open.sqlite
      .prepare(
        `SELECT SUM(total) AS total, SUM(up) AS up, SUM(latency_n) AS n FROM
         (SELECT total, up, latency_n FROM check_hour WHERE monitor_id = @id
          UNION ALL SELECT total, up, latency_n FROM check_day WHERE monitor_id = @id)`,
      )
      .get({ id: main.id });
    expect(totals).toEqual({
      total: 365 * 24 * 60,
      up: 365 * 24 * 59,
      n: 365 * 24 * 59,
    });
    // Old hours are days by now, as this version keeps them.
    expect(
      open.sqlite.prepare("SELECT COUNT(*) FROM check_day").pluck().get(),
    ).toBeGreaterThan(340);
    expect(getState(open.sqlite, main.id)).toMatchObject({
      status: "slow",
      since: NOW - 5 * HOUR,
      lastAlertAt: NOW - 4 * HOUR,
    });
    expect(named(open, "Certificate").expiresAt).toBe(NOW + 40 * DAY);
    expect(named(open, "Backup").heartbeatLastAt).toBe(NOW - 3 * HOUR);
    expect(getState(open.sqlite, named(open, "Mobile app").id)).toMatchObject({
      status: "up",
      since: NOW - 8 * DAY,
    });
    expect(getState(open.sqlite, named(open, "GitHub").id)?.status).toBe(
      "down",
    );
    expect(open.db.select().from(deploy).all()).toMatchObject([
      { version: "v1.2.0", note: "First", ts: NOW - DAY },
    ]);
    expect(open.db.select().from(incident).all()).toMatchObject([
      { id: "auto-1", title: "Main site is down", status: "resolved" },
    ]);
    expect(open.db.select().from(incidentUpdate).all()).toHaveLength(2);
    expect(setting("retentionDays")).toBe(90);

    // Once is enough.
    const after = snapshotDb(open.sqlite);
    expect(importLegacy(open.db, open.sqlite, NOW + 1)).toBeNull();
    expect(snapshotDb(open.sqlite)).toBe(after);
    open.sqlite.close();
  });

  it("does nothing when stopped halfway, and all of it the next time", async () => {
    oldDb(oldPath, 1, 30);
    process.env.LEGACY_DB_PATH = oldPath;
    const open = openDb(":memory:");
    await applied(open);
    const before = snapshotDb(open.sqlite);
    open.sqlite.exec(
      "CREATE TRIGGER stop BEFORE INSERT ON deploy BEGIN SELECT RAISE(ABORT, 'power cut'); END",
    );
    expect(() => importLegacy(open.db, open.sqlite, NOW)).toThrow("power cut");
    open.sqlite.exec("DROP TRIGGER stop");
    expect(snapshotDb(open.sqlite)).toBe(before);
    vi.spyOn(console, "log").mockImplementation(() => {});
    expect(importLegacy(open.db, open.sqlite, NOW)?.deploys).toBe(1);
    open.sqlite.close();
  });

  it("leaves the checks this version has made", async () => {
    oldDb(oldPath, 1, 30);
    process.env.LEGACY_DB_PATH = oldPath;
    const open = openDb(":memory:");
    await applied(open);
    const { id } = named(open, "Main site");
    insertCheck(open.sqlite, {
      monitorId: id,
      ts: NOW - 30 * MINUTE,
      ok: 1,
      statusCode: 200,
      latencyMs: 5,
      error: null,
    });
    vi.spyOn(console, "log").mockImplementation(() => {});
    const counts = importLegacy(open.db, open.sqlite, NOW);
    expect(counts?.checks).toBe(24 * 60 - 30 + 2);
    open.sqlite.close();
  });

  it("reads a database of the first releases, with checkpoints and no hours", async () => {
    const db = new Database(oldPath);
    db.exec(`
      CREATE TABLE checks (id INTEGER PRIMARY KEY, site TEXT, checkpoint TEXT, ts INTEGER, ok INTEGER, status_code INTEGER, latency_ms INTEGER, error TEXT);
      CREATE TABLE checkpoint_state (site TEXT, checkpoint TEXT, status TEXT, consecutive_fails INTEGER, since INTEGER);
      INSERT INTO checks VALUES (1, 'example.com', 'Main site', ${NOW - HOUR}, 1, 200, 100, NULL), (2, 'example.com', 'Main site', ${NOW - HOUR + 1}, 1, 200, 2000, NULL);
      INSERT INTO checkpoint_state VALUES ('example.com', 'Main site', 'up', 0, ${NOW - DAY});
    `);
    db.close();
    process.env.LEGACY_DB_PATH = oldPath;
    const open = openDb(":memory:");
    await applied(open);
    vi.spyOn(console, "log").mockImplementation(() => {});
    expect(importLegacy(open.db, open.sqlite, NOW)).toMatchObject({
      checks: 2,
      hours: 1,
    });
    expect(
      open.sqlite
        .prepare("SELECT total, up, slow, latency_max FROM check_hour")
        .get(),
    ).toEqual({ total: 2, up: 2, slow: 1, latency_max: 2000 });
    open.sqlite.close();
  });

  it("waits, saying so, while no name matches", async () => {
    oldDb(oldPath, 1, 1);
    process.env.LEGACY_DB_PATH = oldPath;
    const open = openDb(":memory:");
    const { config } = checkConfig(
      readYaml(CONFIG.replace("name: example.com", "name: Renamed"), "c"),
    );
    await applyConfig(open, config, { now: NOW });
    const lines: string[] = [];
    const say = (m: string) => lines.push(m);
    expect(importLegacy(open.db, open.sqlite, NOW, say)).toBeNull();
    expect(lines[1]).toContain("none of its pages and monitors");
    // The names it had are put back.
    const again = checkConfig(readYaml(CONFIG, "c"));
    await applyConfig(open, again.config, { now: NOW + 1 });
    expect(importLegacy(open.db, open.sqlite, NOW + 1, say)).not.toBeNull();
    open.sqlite.close();
  });
});

describe("the database file", () => {
  it("knows an old one from a new one and from anything else", () => {
    oldDb(oldPath, 1, 1);
    expect(isLegacyDb(oldPath)).toBe(true);
    const fresh = join(dir, "new.db");
    openDb(fresh).sqlite.close();
    expect(isLegacyDb(fresh)).toBe(false);
    writeFileSync(join(dir, "text"), "not a database at all, only words");
    expect(isLegacyDb(join(dir, "text"))).toBe(false);
    expect(isLegacyDb(join(dir, "nothing"))).toBe(false);
  });

  it("is not migrated over when DB_PATH points at the old one", () => {
    oldDb(oldPath, 1, 1);
    process.env.DB_PATH = oldPath;
    const lines: string[] = [];
    settleDbPath((m) => lines.push(m));
    expect(process.env.DB_PATH).toBe(join(dir, "statoss.db"));
    expect(process.env.LEGACY_DB_PATH).toBe(oldPath);
    expect(lines).toHaveLength(1);
    settleDbPath((m) => lines.push(m));
    expect(lines).toHaveLength(1);
  });
});

describe("applyConfigAtStart", () => {
  it("upgrades an old folder in place, with the old file as it was", async () => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      oldDb(oldPath, 1, 30);
      const bytes = readFileSync(oldPath);
      writeFileSync(join(dir, "config.yaml"), CONFIG);
      process.env.DB_PATH = oldPath;
      await applyConfigAtStart();
      expect(process.env.CONFIG_PATH).toBe(join(dir, "config.yaml"));
      expect(existsSync(join(dir, "statoss.db"))).toBe(true);
      expect(readFileSync(oldPath).equals(bytes)).toBe(true);
      expect(getDrizzle().select().from(monitor).all()).toHaveLength(5);
      expect(
        getSqlite().prepare("SELECT COUNT(*) FROM check_result").pluck().get(),
      ).toBe(24 * 60 + 2);
      expect(readdirSync(dir)).not.toContain("status.db-journal");

      // A start with a broken file changes nothing and does not throw.
      const before = snapshotDb(getSqlite());
      writeFileSync(join(dir, "config.yaml"), "sites: [");
      await applyConfigAtStart();
      expect(warn.mock.calls.flat().join("\n")).toMatch(/config\.yaml:1: /);
      expect(snapshotDb(getSqlite())).toBe(before);
      // Neither does one without it.
      rmSync(join(dir, "config.yaml"));
      await applyConfigAtStart();
      expect(snapshotDb(getSqlite())).toBe(before);
    } finally {
      vi.useRealTimers();
    }
  });
});
