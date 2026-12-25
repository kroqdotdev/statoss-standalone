import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { getDrizzle } from "@/db";
import { deploy, issue, statusPage, user, type StatusPage } from "@/db/schema";
import { createApp } from "@/lib/apps";
import { aroundFacts, type AroundFacts, type AroundWindow } from "@/lib/around";
import { createProject } from "@/lib/projects";
import { AroundThen, CountLines } from "./AroundThen";

process.env.BETTER_AUTH_SECRET = "a-test-secret-long-enough-for-better-auth";

const MIN = 60_000;
const NOW = Date.UTC(2026, 10, 14, 12);
const moment = NOW - 120 * MIN;
// 1 h 13 min long.
const window: AroundWindow = { from: moment - 30 * MIN, to: moment + 43 * MIN };

let page: StatusPage;
let appId = "";
let project = "";

beforeAll(() => {
  // The screen reads through getDrizzle: in tests an in-memory database.
  const db = getDrizzle();
  db.insert(user)
    .values({ id: "u1", name: "Owner", email: "owner@example.com" })
    .run();
  const made = createProject(db, "u1", { name: "Shop" }, NOW);
  if ("error" in made) throw new Error(made.error);
  project = made.project.id;
  db.insert(statusPage)
    .values({
      id: "p1",
      userId: "u1",
      name: "Example",
      slug: "example",
      projectId: project,
    })
    .run();
  page = db.select().from(statusPage).where(eq(statusPage.id, "p1")).get()!;
  const web = createApp(db, "u1", { name: "Web", projectId: project }, NOW);
  if ("error" in web) throw new Error(web.error);
  appId = web.app.id;
  db.insert(deploy)
    .values({ id: "d1", pageId: "p1", ts: moment - 6 * MIN, version: "v1.8.2" })
    .run();
});

const shown = (what: "incident" | "alert") =>
  renderToStaticMarkup(
    createElement(AroundThen, {
      teamId: "u1",
      page,
      what,
      moment,
      window,
      now: NOW,
    }),
  );

const text = (html: string) => html.replace(/<[^>]+>/g, "");

describe("Around this time", () => {
  it("says what the deploy came before: an incident started, an alert opened", () => {
    expect(text(shown("incident"))).toContain(
      "Deployed v1.8.2, 6 min before it started",
    );
    expect(text(shown("alert"))).toContain(
      "Deployed v1.8.2, 6 min before it opened",
    );
  });

  it("says there are no new issues, then lists them under a label that is no heading", () => {
    const none = shown("incident");
    expect(text(none)).toContain("No new issues");
    expect(none).not.toContain("around-new");
    const db = getDrizzle();
    for (let n = 1; n <= 7; n++)
      db.insert(issue)
        .values({
          id: `i${n}`,
          appId,
          num: n,
          title: `Boom ${n}`,
          firstSeen: moment + n,
          lastSeen: moment + n,
          createdAt: moment + n,
        })
        .run();
    const some = shown("incident");
    expect(text(some)).not.toContain("No new issues");
    // The incident's own Issues are found by their heading: this is not one.
    expect(some).toContain('<p id="around-new"');
    expect(some).toContain('<ul aria-labelledby="around-new"');
    expect(some).not.toContain("<h3");
    expect(text(some)).toContain("New issues");
    // More than the five listed: the window's events, not every issue.
    expect(text(some)).toContain("2 more. All events in this time");
    expect(some).toContain(
      `<a class="link" href="/app/projects/${project}/explore?from=${window.from}&amp;to=${window.to}&amp;env=">All events in this time</a>`,
    );
  });
});

describe("the lines that are counts", () => {
  const facts = (over: Partial<AroundFacts> = {}): AroundFacts => ({
    ...aroundFacts(getDrizzle(), "u1", page, moment, window, NOW, {
      errors: true,
      logs: true,
      eventDays: 30,
      logDays: 14,
    })!,
    ...over,
  });
  const lines = (
    f: AroundFacts,
    counts?: Parameters<typeof CountLines>[0]["counts"],
  ) =>
    text(renderToStaticMarkup(createElement(CountLines, { facts: f, counts })));

  it("holds the events against the span as long before the window, and says it", () => {
    expect(
      lines(facts(), { events: { window: 30, before: 14 }, errorLines: 3 }),
    ).toBe("30 events, 14 in the 1 h 13 min before3 error log lines");
    // Until the counts are read, and where ClickHouse did not answer.
    expect(lines(facts())).toBe("EventsError log lines");
    expect(lines(facts(), { events: null, errorLines: null })).toBe(
      "? events? error log lines",
    );
  });

  it("leaves out what is no longer kept instead of saying 0", () => {
    // The span before is gone: the window's count stands alone.
    expect(
      lines(facts({ eventsBefore: false }), {
        events: { window: 30, before: null },
        errorLines: 3,
      }),
    ).toBe("30 events3 error log lines");
    const gone = facts({ events: false, eventsBefore: false, logs: false });
    expect(lines(gone, { events: undefined, errorLines: undefined })).toBe("");
    expect(lines(gone)).toBe("");
    expect(
      lines(facts({ events: false, eventsBefore: false }), {
        events: undefined,
        errorLines: 0,
      }),
    ).toBe("No error log lines");
  });
});
