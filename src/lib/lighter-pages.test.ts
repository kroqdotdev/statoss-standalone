import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { getDrizzle } from "@/db";
import { monitor, statusPage, user } from "@/db/schema";
import { setState } from "./checks";
import { pageStatusNow, pageSummary } from "./dashboard-data";
import { assetHeaders } from "./page-assets";
import { widgetJs } from "./public-feeds";
import { testDb } from "./test-db";

const NOW = Date.UTC(2026, 8, 25, 12);

describe("logos and favicons", () => {
  const row = {
    pageId: "p1",
    kind: "logo" as const,
    contentType: "image/png",
    data: Buffer.from(""),
    updatedAt: 1234,
  };
  it("are kept a year when asked for by their current version", () => {
    expect(assetHeaders(row, "1234")["cache-control"]).toBe(
      "public, max-age=31536000, immutable",
    );
  });
  it("and five minutes otherwise", () => {
    expect(assetHeaders(row, "999")["cache-control"]).toBe(
      "public, max-age=300",
    );
    expect(assetHeaders(row)["cache-control"]).toBe("public, max-age=300");
  });
});

describe("the embed widget", () => {
  it("asks nothing from a hidden tab and asks again when it is shown", () => {
    const js = widgetJs();
    expect(js).toContain("if(document.hidden)return;");
    expect(js).toContain('document.addEventListener("visibilitychange",load)');
    expect(js).not.toContain("no-store");
  });
});

describe("the dashboard's page chip", () => {
  it("says what the full summary says, from the stored states", () => {
    const { sqlite, db } = testDb();
    const page = db
      .select()
      .from(statusPage)
      .where(eq(statusPage.id, "p1"))
      .get()!;
    for (const id of db.select({ id: monitor.id }).from(monitor).all())
      setState(sqlite, {
        monitorId: id.id,
        status: "down",
        consecutiveFails: 2,
        consecutiveSlow: 0,
        since: NOW - 60_000,
      });
    const light = pageStatusNow(page, NOW);
    const full = pageSummary(page, NOW);
    expect(light.overall).toBe(full.overall);
    expect(light.monitorCount).toBe(full.monitors.length);
  });
});

describe("the dashboard's monitor count", () => {
  it("leaves out components, which take no checks", () => {
    const db = getDrizzle();
    db.delete(user).run();
    db.insert(user)
      .values({ id: "u9", name: "Owner", email: "u9@example.test" })
      .run();
    db.insert(statusPage)
      .values({ id: "p9", userId: "u9", name: "Counted", slug: "counted" })
      .run();
    for (const [id, type] of [
      ["a", "http"],
      ["b", "tcp"],
      ["c", "component"],
      ["d", "component"],
    ] as const)
      db.insert(monitor)
        .values({ id, pageId: "p9", name: id, url: "x", type })
        .run();
    const page = db
      .select()
      .from(statusPage)
      .where(eq(statusPage.id, "p9"))
      .get()!;
    const light = pageStatusNow(page, NOW);
    expect(light.monitorCount).toBe(4);
    expect(light.checkedCount).toBe(2);
  });
});
