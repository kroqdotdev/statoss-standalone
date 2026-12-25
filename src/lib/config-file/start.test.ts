import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getDrizzle, type openDb } from "@/db";
import { incident, monitor, statusPage } from "@/db/schema";
import { applyConfigAtStart, configFileStatus } from "./index";

const globals = globalThis as Record<string, unknown>;
const ENV = { ...process.env };
let dir: string;
let config: string;

const TEXT = `
sites:
  - name: example.com
    host: status.example.com
    monitors:
      - { name: A, url: "https://a.example.com" }
`;
const names = () =>
  getDrizzle()
    .select()
    .from(monitor)
    .all()
    .filter((m) => m.archivedAt === null)
    .map((m) => m.name);
/** Two looks at the files, and the time an apply takes. */
const looks = () => vi.advanceTimersByTimeAsync(7_000);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "config-"));
  config = join(dir, "config.yaml");
  process.env.DB_PATH = join(dir, "statoss.db");
  process.env.CONFIG_PATH = config;
  vi.useFakeTimers({
    toFake: ["Date", "setInterval", "clearInterval"],
    now: Date.now(),
  });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  (
    globals.__statossDb as ReturnType<typeof openDb> | undefined
  )?.sqlite.close();
  delete globals.__statossDb;
  delete globals.__statossConfigFile;
  vi.useRealTimers();
  vi.restoreAllMocks();
  process.env = { ...ENV };
  rmSync(dir, { recursive: true, force: true });
});

it("applies the file at start and each time it changes", async () => {
  writeFileSync(config, TEXT);
  await applyConfigAtStart();
  expect(names()).toEqual(["A"]);
  expect(configFileStatus()).toMatchObject({ path: config, error: null });

  writeFileSync(config, TEXT.replace("name: A,", "name: Renamed,"));
  await looks();
  expect(names()).toEqual(["Renamed"]);

  writeFileSync(config, `${TEXT}  - nonsense`);
  await looks();
  expect(names()).toEqual(["Renamed"]);
  expect(configFileStatus()?.error).toMatch(/^config\.yaml:7: /);

  rmSync(config);
  await looks();
  expect(names()).toEqual(["Renamed"]);

  writeFileSync(config, TEXT);
  await looks();
  expect(names()).toEqual(["A"]);
});

it("sees a new incident file, and one whose time comes", async () => {
  writeFileSync(config, TEXT);
  await applyConfigAtStart();
  const incidents = () => getDrizzle().select().from(incident).all();
  mkdirSync(join(dir, "incidents"));
  const soon = new Date(Date.now() + 20_000).toISOString();
  writeFileSync(
    join(dir, "incidents", "outage.yaml"),
    `title: Outage\nstarted: ${soon}\n`,
  );
  await looks();
  expect(incidents()).toEqual([]);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(incidents()).toMatchObject([{ id: "outage", title: "Outage" }]);
});

it("starts without a file, and takes one that comes later", async () => {
  await applyConfigAtStart();
  expect(configFileStatus()).toBeNull();
  expect(getDrizzle().select().from(statusPage).all()).toEqual([]);
  expect(console.warn).not.toHaveBeenCalled();
  writeFileSync(config, TEXT);
  await looks();
  expect(names()).toEqual(["A"]);
});
