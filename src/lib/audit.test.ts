import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDb } from "@/db";
import { auditEvent, member, user } from "@/db/schema";
import type { ApiKey } from "@/db/schema";
import {
  addressOf,
  alertActor,
  auditCsv,
  auditCursor,
  auditEvents,
  auditPerson,
  describeAudit,
  pruneAudit,
  recordAudit,
} from "./audit";
import { ensureOwnTeam } from "./teams";

const globals = globalThis as { __statossDb?: ReturnType<typeof openDb> };
const DAY = 24 * 60 * 60_000;
const NOW = Date.UTC(2026, 8, 29, 12);
const ann = { id: "ann", label: "ann@x.test", address: "203.0.113.9" };

function db() {
  return globals.__statossDb!.db;
}

function person(id: string, email: string) {
  db()
    .insert(user)
    .values({
      id,
      name: id,
      email,
      emailVerified: true,
      createdAt: new Date(NOW),
      updatedAt: new Date(NOW),
    })
    .run();
  ensureOwnTeam(db(), { id, name: id });
}

beforeEach(() => {
  globals.__statossDb = openDb(":memory:");
  person("acme", "owner@acme.test");
  person("ann", "ann@x.test");
});

afterEach(() => vi.unstubAllEnvs());

describe("audit log", () => {
  it("says who did what to what, in the team it was done in", () => {
    recordAudit(db(), "acme", ann, "page.created", {
      type: "page",
      id: "p1",
      label: "Acme",
    });
    const rows = db().select().from(auditEvent).all();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      teamId: "acme",
      actorId: "ann",
      actor: "ann@x.test",
      address: "203.0.113.9",
      action: "page.created",
      targetLabel: "Acme",
    });
    expect(describeAudit(rows[0])).toBe("Made the page Acme");
    expect(auditEvents(db(), "acme")).toHaveLength(1);
    expect(auditEvents(db(), "ann")).toEqual([]);
  });

  it("logs what a person does for themselves in each team they are on", () => {
    db()
      .insert(member)
      .values({
        id: "m1",
        organizationId: "acme",
        userId: "ann",
        role: "member",
        createdAt: new Date(NOW),
      })
      .run();
    auditPerson(
      db(),
      { id: "ann", email: "ann@x.test" },
      "signed-in",
      null,
      "password",
    );
    const rows = db().select().from(auditEvent).all();
    expect(rows.map((r) => r.teamId).sort()).toEqual(["acme", "ann"]);
    expect(describeAudit(rows[0])).toBe("Signed in (password)");
  });

  it("pages newest first and drops what is older than the server keeps", () => {
    for (let i = 0; i < 5; i++)
      recordAudit(
        db(),
        "acme",
        ann,
        "monitor.changed",
        { type: "monitor", label: `m${i}` },
        undefined,
        NOW - i * 60_000,
      );
    recordAudit(
      db(),
      "acme",
      ann,
      "monitor.deleted",
      { type: "monitor", label: "old" },
      undefined,
      NOW - 40 * DAY,
    );
    const first = auditEvents(db(), "acme", { limit: 2 });
    expect(first.map((r) => r.targetLabel)).toEqual(["m0", "m1"]);
    const next = auditEvents(db(), "acme", {
      after: auditCursor(first[1]),
      limit: 2,
    });
    expect(next.map((r) => r.targetLabel)).toEqual(["m2", "m3"]);
    // A year unless the server says otherwise.
    expect(pruneAudit(db(), NOW)).toBe(0);
    vi.stubEnv("RECORD_DAYS", "39");
    expect(pruneAudit(db(), NOW)).toBe(1);
    expect(auditEvents(db(), "acme")).toHaveLength(5);
    expect(auditEvents(db(), "ann")).toEqual([]);
  });

  it("pages through events that share a millisecond", () => {
    for (let i = 0; i < 5; i++)
      recordAudit(
        db(),
        "acme",
        ann,
        "monitor.created",
        { type: "monitor", label: `m${i}` },
        undefined,
        NOW,
      );
    const seen: string[] = [];
    let after: string | undefined;
    for (;;) {
      const rows = auditEvents(db(), "acme", { after, limit: 2 });
      if (rows.length === 0) break;
      seen.push(...rows.map((r) => r.targetLabel!));
      after = auditCursor(rows.at(-1)!);
    }
    expect(seen).toEqual(["m4", "m3", "m2", "m1", "m0"]);
  });

  it("writes CSV a spreadsheet reads as text", () => {
    recordAudit(
      db(),
      "acme",
      ann,
      "incident.opened",
      { type: "incident", id: "i1", label: '=HYPERLINK("x"), "down"' },
      "Acme",
      NOW,
    );
    const [header, line] = auditCsv(auditEvents(db(), "acme")).split("\r\n");
    expect(header).toBe(
      "time,actor,actor_id,address,action,description,target_type,target_id,target,detail",
    );
    expect(line).toBe(
      `2026-09-29T12:00:00.000Z,ann@x.test,ann,203.0.113.9,incident.opened,"Opened the incident =HYPERLINK(""x""), ""down"" (Acme)",incident,i1,"'=HYPERLINK(""x""), ""down""",Acme`,
    );
  });

  it("takes the address Cloudflare saw, not what a client wrote before it", () => {
    vi.stubEnv("TRUST_PROXY", "1");
    const edge = "172.64.0.1";
    const chain = (xff: string) =>
      addressOf(
        new Headers({ "x-forwarded-for": xff, "x-real-ip": "10.0.0.1" }),
      );
    expect(chain(`198.51.100.1, 203.0.113.9, ${edge}`)).toBe("203.0.113.9");
    // A Worker's request reaches us from Cloudflare's own address.
    expect(chain(`203.0.113.7, 2a06:98c0:3600::103, ${edge}`)).toBe(
      "2a06:98c0:3600::103",
    );
    // Straight to the box, Caddy writes the peer alone.
    expect(chain("203.0.113.9")).toBe("203.0.113.9");
    expect(chain("not an address")).toBeNull();
    expect(addressOf(new Headers())).toBeNull();
    // With no proxy in front the header is the client's own.
    vi.stubEnv("TRUST_PROXY", "0");
    expect(chain("203.0.113.9")).toBeNull();
  });
});

describe("alertActor", () => {
  const key = {
    id: "k1",
    name: "CI",
    prefix: "sk_ab",
    createdBy: "u1",
  } as ApiKey;
  it("names a key as alerts always have, and a person through an app as the audit log does", () => {
    expect(alertActor({ key, userId: "u1", write: true })).toEqual({
      by: "API key CI",
      userId: "u1",
    });
    expect(
      alertActor({
        key: { ...key, id: "oauth_g1", name: "Agent" },
        userId: "u1",
        write: true,
        oauth: {
          grantId: "g1",
          clientId: "c1",
          clientName: "Agent",
          personId: "u7",
          personEmail: "seven@example.com",
          scope: "read write",
          appId: null,
          path: "/api/v1",
        },
      }),
    ).toEqual({ by: "seven@example.com via Agent", userId: "u7" });
  });
});
