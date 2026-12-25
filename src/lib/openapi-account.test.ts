import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openDb } from "@/db";
import type { Caller } from "./api";
import { openApiDocument } from "./openapi";
import { accountPaths } from "./openapi-account";

const globals = globalThis as { __statossDb?: ReturnType<typeof openDb> };
const root = join(__dirname, "../..");
const read = (file: string) => readFileSync(join(root, file), "utf8");

const caller: Caller = {
  key: {
    id: "k1",
    userId: "u1",
    name: "agent",
    keyHash: "x",
    prefix: "sk_abcdef",
    access: "write",
    pageId: null,
    lastUsedAt: null,
    createdAt: new Date(0),
    createdBy: null,
    oauthGrantId: null,
    oauthApp: null,
  },
  userId: "u1",
  write: true,
};

describe("the account's setup in the OpenAPI document", () => {
  it("is there whatever the apps, on-call and logs switches say", () => {
    const paths = Object.keys(accountPaths());
    for (const flags of [
      [false, false, false],
      [true, true, true],
    ] as const) {
      const doc = openApiDocument(...flags, false);
      for (const path of paths) expect(doc.paths, path).toHaveProperty([path]);
      for (const tag of [
        "Alert destinations",
        "Alert settings",
        "Subscribers",
        "Team",
        "API keys",
      ])
        expect(
          doc.tags.map((t) => t.name),
          tag,
        ).toContain(tag);
    }
  });

  it("answers what the handlers answer: a 403 for a key that cannot, a 204 for a removal", () => {
    const doc = openApiDocument(false, false, false, false);
    const paths = doc.paths as unknown as Record<
      string,
      Record<string, { responses: Record<string, unknown> }>
    >;
    for (const [path, method] of [
      ["/alert-destinations", "post"],
      ["/alert-destinations/{destinationId}", "patch"],
      ["/pages/{pageId}/subscribers", "post"],
      ["/team/invitations", "post"],
      ["/team/members/{memberId}", "patch"],
      ["/keys", "post"],
    ] as const)
      expect(paths[path][method].responses, `${method} ${path}`).toHaveProperty(
        "403",
      );
    for (const [path, method] of [
      ["/alert-destinations/{destinationId}", "delete"],
      ["/pages/{pageId}/subscribers/{subscriberId}", "delete"],
      ["/team/invitations/{invitationId}", "delete"],
      ["/team/members/{memberId}", "delete"],
      ["/keys/{keyId}", "delete"],
    ] as const)
      expect(paths[path][method].responses, `${method} ${path}`).toHaveProperty(
        "204",
      );
  });
});

describe("the account's setup in the docs", () => {
  it("has every MCP tool on the agents page", async () => {
    globals.__statossDb = openDb(":memory:");
    const { accountSetupTools } = await import("./mcp-tools-account");
    const names = accountSetupTools(caller, null).map((t) => t.name);
    expect(names).toHaveLength(20);
    const agents = read("src/app/docs/agents/page.tsx");
    for (const name of names) expect(agents, name).toContain(name);
  });

  it("says what stays in the dashboard", () => {
    for (const file of [
      "src/app/docs/api/page.tsx",
      "src/app/docs/agents/page.tsx",
    ])
      expect(read(file), file).toMatch(/single sign-on/);
  });
});
