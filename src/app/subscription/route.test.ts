import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { openDb } from "@/db";
import { monitor, statusPage, subscriber, user } from "@/db/schema";

const { GET, POST } = await import("./route");

const globals = globalThis as { __statossDb?: ReturnType<typeof openDb> };
const APP = "http://localhost:3000";

function db() {
  return globals.__statossDb!.db;
}

beforeEach(() => {
  globals.__statossDb = openDb(":memory:");
  db()
    .insert(user)
    .values({ id: "u1", name: "Owner", email: "owner@example.com" })
    .run();
  db()
    .insert(statusPage)
    .values({ id: "p1", userId: "u1", name: "Acme", slug: "acme" })
    .run();
  for (const [id, name, groupName] of [
    ["m1", "API", "Core"],
    ["m2", "Checkout", "Core"],
    ["m3", "Docs", null],
  ] as const)
    db()
      .insert(monitor)
      .values({ id, pageId: "p1", name, groupName, url: "https://acme.test" })
      .run();
  db()
    .insert(subscriber)
    .values({
      id: "s1",
      pageId: "p1",
      email: "ana@example.com",
      token: "tok-ana",
      monitorIds: JSON.stringify(["m2"]),
      confirmedAt: 1,
    })
    .run();
});

function save(ticked: string[]) {
  const form = new FormData();
  form.set("token", "tok-ana");
  for (const id of ticked) form.append("monitorIds", id);
  return POST(
    new Request(`${APP}/subscription`, { method: "POST", body: form }),
  );
}

const follows = () =>
  db().select().from(subscriber).where(eq(subscriber.id, "s1")).get()
    ?.monitorIds;

describe("the page that changes what a subscriber gets", () => {
  it("shows the page's monitors with the ones followed ticked, and changes nothing on GET", async () => {
    const res = await GET(new Request(`${APP}/subscription?token=tok-ana`));
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Updates from Acme");
    expect(html).toContain("ana@example.com gets incidents on one monitor");
    expect(html).toContain("<h2>Core</h2>");
    expect(html).toContain('value="m2" checked');
    expect(html).not.toContain('value="m1" checked');
    expect(html).toContain('href="/unsubscribe?token=tok-ana"');
    expect(follows()).toBe(JSON.stringify(["m2"]));
  });

  it("saves the ticks, and none or all of them as the whole page", async () => {
    const res = await save(["m1", "m3", "elsewhere"]);
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toContain("saved=1");
    expect(follows()).toBe(JSON.stringify(["m1", "m3"]));
    await save([]);
    expect(follows()).toBeNull();
    await save(["m1", "m2", "m3"]);
    expect(follows()).toBeNull();
  });

  it("offers only the way off to an address a private page no longer lists", async () => {
    db()
      .update(statusPage)
      .set({ isPrivate: true })
      .where(eq(statusPage.id, "p1"))
      .run();
    const html = await (
      await GET(new Request(`${APP}/subscription?token=tok-ana`))
    ).text();
    expect(html).toContain("is not on this page's list any more");
    expect(html).not.toContain("Checkout");
    await save(["m1"]);
    expect(follows()).toBe(JSON.stringify(["m2"]));
  });

  it("says a stale link is no longer valid", async () => {
    const res = await GET(new Request(`${APP}/subscription?token=nope`));
    expect(res.status).toBe(404);
  });
});
