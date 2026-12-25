import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openDb } from "@/db";
import {
  incident,
  incidentMonitor,
  incidentTemplate,
  incidentUpdate,
  monitor,
} from "@/db/schema";
import { notifySubscribers } from "../incident-ops";
import { addUpdate } from "../incidents";
import { checkConfig } from "./schema";
import { readYaml } from "./source";
import { applyConfig } from "./index";

vi.mock("../incident-ops", { spy: true });

const FIXTURES = join(__dirname, "fixtures");
const NOW = Date.parse("2026-10-10T12:00:00Z");
const HOUR = 60 * 60 * 1000;

let open: ReturnType<typeof openDb>;
let dir: string;
const EXAMPLE = readFileSync(join(FIXTURES, "config.example.yaml"), "utf8");

beforeEach(() => {
  open = openDb(":memory:");
  dir = mkdtempSync(join(tmpdir(), "incidents-"));
  cpSync(join(FIXTURES, "incidents"), dir, { recursive: true });
  vi.mocked(notifySubscribers).mockClear();
});
afterEach(() => {
  open.sqlite.close();
  rmSync(dir, { recursive: true, force: true });
});

async function apply(now = NOW, incidents = dir) {
  const warnings: string[] = [];
  const { config } = checkConfig(readYaml(EXAMPLE, "config.yaml"));
  const { wakeAt } = await applyConfig(open, config, {
    incidents,
    now,
    warn: (m) => warnings.push(m),
  });
  return {
    wakeAt,
    warnings: warnings.filter((w) => !/reset-password|SMTP/.test(w)),
  };
}
const row = (id: string) =>
  open.db.select().from(incident).where(eq(incident.id, id)).get();
const updates = (id: string) =>
  open.db
    .select()
    .from(incidentUpdate)
    .where(eq(incidentUpdate.incidentId, id))
    .orderBy(incidentUpdate.createdAt)
    .all();

const API = "2026-09-12-elevated-api-errors";
const SLOW = "2026-09-14-slow-uploads";

it("makes incidents of the old example files under their names", async () => {
  expect((await apply()).warnings).toEqual([]);
  expect(row(API)).toMatchObject({
    title: "Elevated API errors",
    status: "resolved",
    impact: "partial",
    startedAt: Date.parse("2026-09-12T14:05:00Z"),
    resolvedAt: Date.parse("2026-09-12T15:10:00Z"),
    auto: false,
    internal: false,
  });
  // The file's line breaks go, its paragraphs stay.
  expect(row(API)?.postmortem?.split("\n\n")).toHaveLength(2);
  expect(row(API)?.postmortem).toContain("A deploy at 13:50 UTC doubled");
  expect(updates(API).map((u) => u.status)).toEqual([
    "investigating",
    "identified",
    "resolved",
  ]);
  const [link] = open.db.select().from(incidentMonitor).all();
  expect(link.impact).toBe("none");
  expect(row(SLOW)).toMatchObject({ status: "monitoring", resolvedAt: null });
  // Weeks old by now: nobody is mailed about them.
  expect(notifySubscribers).not.toHaveBeenCalled();
});

it("makes templates, with the monitors the page has", async () => {
  await apply();
  const templates = open.db.select().from(incidentTemplate).all();
  expect(templates.map((t) => t.name).sort()).toEqual([
    "degraded",
    "outage",
    "postmortem",
  ]);
  const outage = templates.find((t) => t.name === "outage");
  const api = open.db
    .select()
    .from(monitor)
    .where(eq(monitor.name, "API health"))
    .get();
  expect(outage).toMatchObject({
    title: "Service outage",
    impact: "major",
    monitorIds: JSON.stringify([api?.id]),
  });
  rmSync(join(dir, "templates", "outage.md"));
  await apply(NOW + 1);
  expect(open.db.select().from(incidentTemplate).all()).toHaveLength(2);
});

it("leaves what the dashboard did until the file changes", async () => {
  await apply();
  addUpdate(open.db, SLOW, "resolved", "Fixed by hand.", NOW);
  open.db
    .update(incident)
    .set({ resolvedAt: NOW })
    .where(eq(incident.id, SLOW))
    .run();
  await apply(NOW + 1);
  expect(row(SLOW)?.resolvedAt).toBe(NOW);
  const file = join(dir, `${SLOW}.yaml`);
  const text = readFileSync(file, "utf8");
  writeFileSync(file, text.replace("Slow uploads", "Very slow uploads"));
  await apply(NOW + 2);
  expect(row(SLOW)?.title).toBe("Very slow uploads");
  expect(updates(SLOW).map((u) => u.body)).toContain("Fixed by hand.");
  expect(updates(SLOW)).toHaveLength(3);
});

it("mails a new update once", async () => {
  await apply();
  const at = new Date(NOW - 60_000).toISOString();
  const file = join(dir, `${SLOW}.yaml`);
  writeFileSync(
    file,
    `${readFileSync(file, "utf8").trimEnd()}\n  - { at: ${at}, status: resolved, body: Fast again. }\n`,
  );
  await apply();
  await apply(NOW + 1);
  expect(notifySubscribers).toHaveBeenCalledTimes(1);
  expect(vi.mocked(notifySubscribers).mock.calls[0][3].body).toBe(
    "Fast again.",
  );
});

it("takes a deleted file's incident off the page, and puts it back", async () => {
  await apply();
  const file = join(dir, `${SLOW}.yaml`);
  const text = readFileSync(file, "utf8");
  rmSync(file);
  await apply(NOW + 1);
  expect(row(SLOW)).toMatchObject({ internal: true, status: "resolved" });
  writeFileSync(file, text);
  await apply(NOW + 2);
  expect(row(SLOW)).toMatchObject({
    internal: false,
    status: "monitoring",
    resolvedAt: null,
  });
});

it("keeps everything when the folder is not there", async () => {
  await apply();
  await apply(NOW + 1, join(dir, "nowhere"));
  expect(row(SLOW)?.internal).toBe(false);
  expect(open.db.select().from(incidentTemplate).all()).toHaveLength(3);
});

it("names what is wrong with a file and keeps what it last said", async () => {
  await apply();
  const file = join(dir, `${API}.md`);
  const text = readFileSync(file, "utf8");
  writeFileSync(file, text.replace("impact: partial", "impact: terrible"));
  writeFileSync(
    join(dir, "x.yaml"),
    "title: X\nstarted: 2026-01-01\nmonitors: [Nope]\n",
  );
  const { warnings } = await apply(NOW + 1);
  expect(warnings).toHaveLength(2);
  expect(warnings[0]).toMatch(new RegExp(`^${API}\\.md:8: impact: `));
  expect(warnings[1]).toBe(
    'x.yaml: "Nope" is not a monitor or component of example.com',
  );
  expect(row(API)?.impact).toBe("partial");
});

it("waits for an incident that starts later", async () => {
  const started = NOW + HOUR;
  writeFileSync(
    join(dir, "later.yaml"),
    `title: Later\nstarted: ${new Date(started).toISOString()}\n`,
  );
  expect((await apply()).wakeAt).toBe(started);
  expect(row("later")).toBeUndefined();
  expect((await apply(started)).wakeAt).toBeNull();
  expect(row("later")?.status).toBe("investigating");
});
