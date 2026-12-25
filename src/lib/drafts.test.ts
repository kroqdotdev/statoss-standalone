import { describe, expect, it, vi } from "vitest";
import { deploy, draftUse, monitor, user } from "@/db/schema";
import { insertCheck } from "./checks";
import {
  draftRequest,
  DRAFTS_PER_DAY,
  incidentEvidence,
  incidentFacts,
  plainDraft,
  redactText,
  publicTarget,
  returnDraftSlot,
  takeDraftSlot,
  writeDraft,
} from "./drafts";
import type { IncidentView } from "./incidents";
import { testDb } from "./test-db";
import { useTestPlaces } from "./test-places";

const START = Date.UTC(2026, 8, 21, 14, 0, 0);
const MINUTE = 60_000;

const VIEW: IncidentView = {
  id: "i1",
  kind: "incident",
  title: "Main site is down",
  status: "investigating",
  impact: "partial",
  startedAt: START,
  endsAt: null,
  resolvedAt: START + 20 * MINUTE,
  auto: true,
  postmortem: null,
  monitors: [{ id: "m1", name: "Main site", impact: "partial" }],
  updates: [
    {
      id: "u1",
      status: "investigating",
      body: "Main site is not responding.",
      createdAt: START,
    },
  ],
};

describe("incident facts", () => {
  it("lists the failed runs, where they were seen, the deploys and the updates", () => {
    useTestPlaces();
    const { db, sqlite } = testDb();
    const ok = {
      monitorId: "m1",
      ok: 1 as const,
      statusCode: 200,
      error: null,
    };
    insertCheck(sqlite, { ...ok, ts: START - 40 * MINUTE, latencyMs: 80 });
    for (let i = -1; i < 19; i++)
      insertCheck(sqlite, {
        monitorId: "m1",
        ts: START + i * MINUTE,
        ok: 0,
        statusCode: null,
        latencyMs: null,
        error: "timeout",
        location: "berlin",
        remoteOk: 0,
        remoteLocation: "oslo",
      });
    insertCheck(sqlite, { ...ok, ts: START + 19 * MINUTE, latencyMs: 90 });
    db.insert(deploy)
      .values({
        id: "d1",
        pageId: "p1",
        version: "v1.4.2",
        ts: START - 5 * MINUTE,
      })
      .run();
    const facts = incidentFacts(
      db,
      sqlite,
      { id: "p1", name: "Example" },
      VIEW,
      db.select().from(monitor).all(),
      START + 30 * MINUTE,
    );
    expect(facts).toContain("Resolved: 2026-09-21 14:20 UTC");
    expect(facts).toContain(
      "Failed from 2026-09-21 13:59 UTC until a check passed at 2026-09-21 14:19 UTC: 20 failed checks, 20 of them timeouts. Errors: timeout. Seen from Berlin, Germany \u00b7 Oslo, Norway.",
    );
    expect(facts).toContain("Mean response time in the hour before: 80 ms.");
    expect(facts).toContain("v1.4.2 at 2026-09-21 13:55 UTC");
    expect(facts).toContain("[investigating] Main site is not responding.");
  });

  it("sends a URL without its query string or credentials", () => {
    expect(
      publicTarget({
        type: "http",
        url: "https://user:pw@api.example.com/health?token=secret",
      }),
    ).toBe("https://api.example.com/health");
    expect(publicTarget({ type: "tcp", url: "db.example.com" })).toBe(
      "db.example.com",
    );
  });
});

describe("draft requests", () => {
  it("asks OpenRouter for the text, from providers that keep nothing", async () => {
    process.env.OPENROUTER_API_KEY = "k";
    const fetchFn = vi.fn(async () =>
      Response.json({
        choices: [
          { message: { content: " We are investigating \u2014 now. " } },
        ],
      }),
    );
    await expect(writeDraft("update", "facts", fetchFn)).resolves.toEqual({
      text: "We are investigating, now.",
    });
    const [url, init] = fetchFn.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(JSON.parse(String(init.body))).toMatchObject({
      model: "xiaomi/mimo-v2.6-flash",
      provider: { data_collection: "deny" },
    });
    expect(draftRequest("postmortem", "facts", "m").messages).toHaveLength(2);
    const refused = vi.fn(async () => new Response("{}", { status: 402 }));
    await expect(writeDraft("update", "facts", refused)).resolves.toEqual({
      error: "Drafts are not set up on this server.",
    });
    // A service that cannot be reached can be stood in for; a refusal cannot.
    const down = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    });
    await expect(writeDraft("update", "facts", down)).resolves.toEqual({
      error: "The drafting service could not be reached.",
      unreachable: true,
    });
    delete process.env.OPENROUTER_API_KEY;
  });

  it("stops an account at the day's allowance and starts again the next day", () => {
    const { db } = testDb();
    db.insert(user)
      .values({ id: "u2", name: "Other", email: "other@example.com" })
      .run();
    const day = Date.UTC(2026, 8, 21, 8);
    for (let i = 0; i < DRAFTS_PER_DAY; i++)
      expect(takeDraftSlot(db, "u1", day)).toBe(true);
    expect(takeDraftSlot(db, "u1", day)).toBe(false);
    // A draft that never came gives its slot back.
    returnDraftSlot(db, "u1", day);
    expect(takeDraftSlot(db, "u1", day)).toBe(true);
    expect(takeDraftSlot(db, "u2", day)).toBe(true);
    expect(takeDraftSlot(db, "u1", day + 24 * 60 * MINUTE)).toBe(true);
    // The count is in the database, so a restart does not reset it, and
    // days before yesterday are dropped as the account asks again.
    const rows = db.select().from(draftUse).all();
    expect(rows.map((r) => `${r.userId} ${r.day} ${r.count}`).sort()).toEqual([
      "u1 2026-09-21 20",
      "u1 2026-09-22 1",
      "u2 2026-09-21 1",
    ]);
    takeDraftSlot(db, "u1", day + 3 * 24 * 60 * MINUTE);
    expect(
      db
        .select()
        .from(draftUse)
        .all()
        .filter((r) => r.userId === "u1"),
    ).toHaveLength(1);
  });
});

describe("what a draft is written from", () => {
  it("takes secrets out of errors, deploy notes and updates, and keeps hashes", () => {
    expect(
      redactText(
        "GET https://user:pw@api.example.com/v1/x?token=abc failed: Authorization Bearer sk_live_51HxQabcdefghijk",
      ),
    ).toBe(
      "GET https://api.example.com/v1/x failed: Authorization Bearer [hidden]",
    );
    expect(redactText("rolled out with api_key=12345678abc to prod")).toBe(
      "rolled out with api_key=[hidden] to prod",
    );
    expect(
      redactText("key ghp_abcdefghijklmnopqrstuvwxyz0123456789 leaked"),
    ).toBe("key [hidden] leaked");
    expect(redactText("AKIAABCDEFGHIJKLMNOP in the log")).toBe(
      "[hidden] in the log",
    );
    // A commit hash and a plain sentence stay as they are.
    expect(
      redactText("deployed 9f8e7d6c5b4a39281706f5e4d3c2b1a098765432 to prod"),
    ).toBe("deployed 9f8e7d6c5b4a39281706f5e4d3c2b1a098765432 to prod");
    expect(redactText("Main site is not responding.")).toBe(
      "Main site is not responding.",
    );
  });

  it("counts the monitors, runs, deploys and updates it holds", () => {
    const { db, sqlite } = testDb();
    insertCheck(sqlite, {
      monitorId: "m1",
      ts: START + MINUTE,
      ok: 0,
      statusCode: null,
      latencyMs: null,
      error: "timeout",
    });
    const evidence = incidentEvidence(
      db,
      sqlite,
      { id: "p1", name: "Acme" },
      VIEW,
      db.select().from(monitor).all(),
      START + 30 * MINUTE,
    );
    expect(evidence).toMatchObject({
      monitors: 1,
      failedRuns: 1,
      deploys: 0,
      updates: 1,
    });
    expect(evidence.text).toContain("Monitor: ");
  });

  it("writes a plain draft from the incident's times when the model cannot", () => {
    expect(plainDraft("update", VIEW, START + 30 * MINUTE)).toBe(
      "Main site was degraded from 14:00 UTC to 14:20 UTC, 20 min. Service is back. [Cause, once known.]",
    );
    const open = { ...VIEW, resolvedAt: null, impact: "major" as const };
    expect(plainDraft("update", open, START + 30 * MINUTE)).toBe(
      "Main site has been down since 14:00 UTC, 30 min so far. [What customers see, and what we are doing.]",
    );
    const pm = plainDraft("postmortem", VIEW, START + 30 * MINUTE);
    expect(pm.split("\n\n").map((p) => p.split("\n")[0])).toEqual([
      "Summary",
      expect.any(String),
      "Timeline",
      "14:00 UTC The incident began.",
      "Impact",
      "Main site, 20 min.",
      "Cause",
      "[Cause]",
      "What we are changing",
      "[Changes]",
    ]);
    expect(pm).toContain("14:00 UTC Main site is not responding.");
    expect(pm).toContain("14:20 UTC Service was back.");
  });
});
