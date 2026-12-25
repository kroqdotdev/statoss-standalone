import { describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { alertDestination, incident, statusPage } from "@/db/schema";
import { addDestination, setPageTicks } from "./alert-destinations";
import { insertCheck } from "./checks";
import type { Mail } from "./mail";
import {
  buildMonthlyReport,
  renderMonthlyReport,
  reportAddresses,
  sendDueReports,
} from "./reports";
import { testDb } from "./test-db";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
// August 2026, and a "now" on 1 September.
const AUG = Date.UTC(2026, 7, 1);
const SEP = Date.UTC(2026, 8, 1, 3, 0, 0);

function fill(sqlite: ReturnType<typeof testDb>["sqlite"], failAt: number[]) {
  // One check per hour through August, failing at the given hours.
  for (let h = 0; h < 31 * 24; h++) {
    const failed = failAt.includes(h);
    insertCheck(sqlite, {
      monitorId: "m1",
      ts: AUG + h * HOUR,
      ok: failed ? 0 : 1,
      statusCode: failed ? 500 : 200,
      latencyMs: failed ? null : 120,
      error: failed ? "unexpected status 500" : null,
    });
  }
}

describe("buildMonthlyReport", () => {
  it("totals the month, finds the worst day and lists incidents", () => {
    const { sqlite, db } = testDb();
    fill(sqlite, [5 * 24 + 3, 5 * 24 + 4, 20 * 24 + 1]);
    db.insert(incident)
      .values({
        id: "i1",
        pageId: "p1",
        kind: "incident",
        title: "Main site is down",
        status: "resolved",
        startedAt: AUG + (5 * 24 + 3) * HOUR,
        resolvedAt: AUG + (5 * 24 + 5) * HOUR,
        auto: true,
      })
      .run();
    const r = buildMonthlyReport(
      db,
      sqlite,
      {
        id: "p1",
        name: "Example",
        url: "https://example.example.net",
        uptimeTarget: 99.9,
      },
      AUG,
    );
    expect(r.month).toBe("August 2026");
    expect(r.totals.total).toBe(744);
    expect(r.uptime).toBeCloseTo((741 / 744) * 100, 3);
    // 3 of 744 checks over a 31-day month: about 3 hours.
    expect(r.downMinutes).toBe(180);
    expect(r.worstDay).toEqual({ ts: AUG + 5 * DAY, uptime: (22 / 24) * 100 });
    expect(r.incidents).toEqual([
      {
        title: "Main site is down",
        startedAt: AUG + (5 * 24 + 3) * HOUR,
        minutes: 120,
      },
    ]);
    expect(r.budgetMinutes).toBe(45);
    const mail = renderMonthlyReport(r);
    expect(mail.subject).toBe("Example: August 2026 uptime report");
    expect(mail.text).toContain(
      "Example was 99.59% up in August, 2 h 15 min over its 45 min budget.",
    );
    expect(mail.text).toContain("- Main site: 99.59% up, 3 h down");
    expect(mail.text).toContain(
      "One incident: Main site is down (6 Aug, 2 h).",
    );
    // A lead sentence, a list and a line: nothing more between them.
    expect(mail.html.match(/<p style="margin:0 0 16px">/g)).toHaveLength(2);
  });
});

describe("sendDueReports", () => {
  it("sends once per page and month, to pages that want it", async () => {
    const { sqlite, db } = testDb();
    fill(sqlite, []);
    const wants = (monthlyReport: boolean) =>
      db
        .update(statusPage)
        .set({ monthlyReport })
        .where(eq(statusPage.id, "p1"))
        .run();
    db.update(statusPage)
      .set({ createdAt: new Date(AUG), alertOwnerEmail: false })
      .where(eq(statusPage.id, "p1"))
      .run();
    const ops = addDestination(
      db,
      "u1",
      { kind: "email", target: "ops@example.com" },
      AUG,
    ).row;
    db.update(alertDestination)
      .set({ confirmedAt: new Date(AUG), token: null })
      .run();
    setPageTicks(db, "u1", "p1", [ops.id]);
    const send = vi.fn<(mail: Mail) => Promise<void>>().mockResolvedValue();
    // Turned off, nothing goes out.
    wants(false);
    expect(await sendDueReports(db, sqlite, SEP, send)).toBe(0);
    wants(true);
    expect(await sendDueReports(db, sqlite, SEP, send)).toBe(1);
    expect(send.mock.calls[0][0].to).toBe("ops@example.com");
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0].subject).toContain("August 2026");
    // The same month is not sent twice, even on a later day.
    expect(await sendDueReports(db, sqlite, SEP + 5 * DAY, send)).toBe(0);
    expect(
      db.select({ m: statusPage.lastReportMonth }).from(statusPage).get()?.m,
    ).toBe("2026-08");
  });
});

describe("where the report goes", () => {
  it("goes to every address the page's alerts go to, or the account's", () => {
    const row = (id: string, target: string, confirmed: boolean) => ({
      id,
      userId: "u1",
      kind: "email" as const,
      target,
      secret: null,
      eu: false,
      emergency: false,
      label: null,
      externalId: null,
      token: confirmed ? null : "t",
      confirmedAt: confirmed ? new Date(1) : null,
      createdAt: new Date(1),
    });
    expect(
      reportAddresses({ alertOwnerEmail: true }, "o@x.test", [
        row("a", "ops@x.test", true),
        row("b", "late@x.test", false),
      ]),
    ).toEqual(["o@x.test", "ops@x.test"]);
    expect(reportAddresses({ alertOwnerEmail: false }, "o@x.test", [])).toEqual(
      ["o@x.test"],
    );
  });
});
