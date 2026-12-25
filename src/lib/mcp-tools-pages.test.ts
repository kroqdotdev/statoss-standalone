import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDb } from "@/db";
import {
  app,
  incident,
  member,
  monitor,
  oauthClient,
  oauthGrant,
  oauthToken,
  statusPage,
  user,
} from "@/db/schema";
import { authenticate, type Caller } from "./api";
import { ACCESS_PREFIX, hashSecret } from "./oauth";
import { ensureProjects } from "./projects";
import { ensureOwnTeam } from "./teams";
import { useTestPlaces } from "@/lib/test-places";

const state = vi.hoisted(() => ({ checked: [] as string[] }));
vi.mock("./viewer-mail", () => ({ sendViewerInvite: () => Promise.resolve() }));
vi.mock("./vendors", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./vendors")>()),
  refreshVendorNow: () => Promise.resolve(undefined),
}));
vi.mock("./scheduler", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./scheduler")>()),
  checkMonitorNow: (id: string) => {
    state.checked.push(id);
    return Promise.resolve(null);
  },
}));
vi.mock("./subscribers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./subscribers")>()),
  mailSubscribers: () => Promise.resolve(0),
}));

const { accountTools, callableTools } = await import("./mcp-tools");
const { PAGE_FIELDS } = await import("./api-pages");

const globals = globalThis as { __statossDb?: ReturnType<typeof openDb> };
let handle: ReturnType<typeof openDb>;

function caller(
  by: string | null,
  extra: { write?: boolean; pageId?: string | null; userId?: string } = {},
): Caller {
  const write = extra.write ?? true;
  const userId = extra.userId ?? "u1";
  return {
    key: {
      id: `k-${by}-${write}-${extra.pageId ?? "all"}`,
      userId,
      name: "agent",
      keyHash: "x",
      prefix: "sk_x",
      access: write ? "write" : "read",
      pageId: extra.pageId ?? null,
      lastUsedAt: null,
      oauthGrantId: null,
      oauthApp: null,
      createdAt: new Date(0),
      createdBy: by,
    },
    userId,
    write,
  };
}

const owner = caller("u1");

async function run(
  who: Caller,
  name: string,
  args: Record<string, unknown> = {},
) {
  const tool = callableTools(who).find((t) => t.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  return (await tool.run(args)) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
}

/** The refusal a tool's run threw, as its message. */
async function refused(who: Caller, name: string, args = {}) {
  try {
    await run(who, name, args);
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error(`${name} did not refuse`);
}

afterEach(() => vi.unstubAllEnvs());

beforeEach(() => {
  useTestPlaces([
    { code: "iad", label: "Virginia, USA", region: "north-america" },
    { code: "ord", label: "Chicago, USA", region: "north-america" },
  ]);
  vi.stubEnv("ROOT_DOMAIN", "statoss.test");
  state.checked = [];
  handle = openDb(":memory:");
  globals.__statossDb = handle;
  const { db } = handle;
  for (const [id, email] of [
    ["u1", "owner@example.com"],
    ["adm", "admin@example.com"],
    ["mem", "member@example.com"],
  ])
    db.insert(user).values({ id, name: id, email }).run();
  ensureOwnTeam(db, { id: "u1", name: "Owner" });
  db.insert(member)
    .values([
      {
        id: "m-adm",
        organizationId: "u1",
        userId: "adm",
        role: "admin",
        createdAt: new Date(),
      },
      {
        id: "m-mem",
        organizationId: "u1",
        userId: "mem",
        role: "member",
        createdAt: new Date(),
      },
    ])
    .run();
  db.insert(statusPage)
    .values({ id: "p1", userId: "u1", name: "Shop", slug: "shop" })
    .run();
  db.insert(monitor)
    .values({ id: "m1", pageId: "p1", name: "API", url: "https://a.example" })
    .run();
});

const WRITING = [
  "create_page",
  "create_project",
  "update_project",
  "update_page",
  "set_custom_domain",
  "check_custom_domain",
  "remove_custom_domain",
  "delete_page",
  "update_page_access",
  "update_monitor",
  "delete_monitor",
  "check_monitor",
  "reorder_monitors",
  "update_incident",
  "delete_incident",
];

describe("the page and monitor tools", () => {
  it("show a read key what it can read and a write key everything", () => {
    const read = accountTools(caller("u1", { write: false })).map(
      (t) => t.name,
    );
    expect(read).toContain("get_page_access");
    for (const name of WRITING) expect(read, name).not.toContain(name);
    const write = accountTools(owner).map((t) => t.name);
    for (const name of WRITING) expect(write, name).toContain(name);
  });

  it("answer a read key's call to a writing tool with a refusal", async () => {
    const reader = caller("u1", { write: false });
    for (const name of WRITING)
      expect(await refused(reader, name, { pageId: "p1" }), name).toBe(
        "This key can only read.",
      );
  });

  it("keep create_page from a key held to one page, and delete_page from a member's key", async () => {
    const listed = (who: Caller) =>
      accountTools(who)
        .filter((t) => !t.hidden)
        .map((t) => t.name);
    expect(listed(owner)).toEqual(
      expect.arrayContaining(["create_page", "delete_page"]),
    );
    const held = caller("u1", { pageId: "p1" });
    expect(listed(held)).not.toContain("create_page");
    expect(await refused(held, "create_page", { name: "X" })).toContain(
      "one page",
    );
    const member = caller("mem");
    expect(listed(member)).not.toContain("delete_page");
    expect(listed(member)).toContain("update_page");
    expect(listed(caller("adm"))).toContain("delete_page");
  });

  it("take every field the page route takes", () => {
    const tool = accountTools(owner).find((t) => t.name === "update_page");
    const properties = Object.keys(
      (tool?.inputSchema.properties ?? {}) as Record<string, unknown>,
    );
    expect(properties.sort()).toEqual(["pageId", ...PAGE_FIELDS].sort());
  });
});

describe("create_page and update_page", () => {
  it("make a page with a monitor, and change its address and looks", async () => {
    const made = await run(owner, "create_page", {
      name: "Northwind",
      slug: "northwind",
      url: "https://api.northwind.example",
    });
    expect(made.page).toMatchObject({ slug: "northwind" });
    expect(made.monitor).toMatchObject({ pageId: made.page.id });
    const changed = await run(owner, "update_page", {
      pageId: made.page.id,
      slug: "north",
      accent: "#112233",
      theme: "light",
      range: "7d",
    });
    expect(changed).toMatchObject({
      slug: "north",
      accent: "#112233",
      theme: "light",
      range: "7d",
    });
  });

  it("stop at a taken address and at the server's page limit", async () => {
    expect(
      await refused(owner, "create_page", { name: "Again", slug: "shop" }),
    ).toBe("That address is taken. Pick another.");
    vi.stubEnv("MAX_PAGES", "1");
    expect(await refused(owner, "create_page", { name: "Second" })).toBe(
      "This server allows a team 1 status page.",
    );
  });
});

describe("the project tools", () => {
  it("make, list, read and change a project, and move a page into it", async () => {
    ensureProjects(handle.db, 1);
    const made = await run(owner, "create_project", { name: "Northwind" });
    expect(made.project).toMatchObject({
      name: "Northwind",
      slug: "northwind",
      pages: [],
      apps: [],
    });
    const id = made.project.id as string;
    const listed = await run(owner, "list_projects");
    expect(listed.projects.map((p: { name: string }) => p.name)).toEqual([
      "Northwind",
      "Shop",
    ]);
    const changed = await run(owner, "update_project", {
      projectId: "northwind",
      name: "Northwind Trading",
      hue: "teal",
    });
    expect(changed.project).toMatchObject({ id, hue: "teal" });
    await run(owner, "update_page", { pageId: "p1", projectId: id });
    const read = await run(owner, "get_project", { projectId: id });
    expect(read.project.pages).toEqual([
      { id: "p1", name: "Shop", slug: "shop" },
    ]);
    expect(
      await refused(owner, "update_project", { projectId: id, nope: 1 }),
    ).toContain("nope is not a field");
    expect(await refused(owner, "get_project", { projectId: "x" })).toBe(
      "No such project for this key.",
    );
  });

  it("show a key held to one page its own project, and no tool that changes projects", async () => {
    ensureProjects(handle.db, 1);
    await run(owner, "create_project", { name: "Other" });
    const held = caller("u1", { pageId: "p1" });
    const listed = await run(held, "list_projects");
    expect(listed.projects.map((p: { name: string }) => p.name)).toEqual([
      "Shop",
    ]);
    const names = accountTools(held)
      .filter((t) => !t.hidden)
      .map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["list_projects"]));
    expect(names).not.toContain("create_project");
    expect(names).not.toContain("update_project");
    expect(await refused(held, "create_project", { name: "X" })).toContain(
      "one page",
    );
  });
});

describe("delete_page", () => {
  const exists = () =>
    handle.db.select().from(statusPage).where(eq(statusPage.id, "p1")).get() !==
    undefined;

  it("says what would go until confirm is the address", async () => {
    const asked = await run(owner, "delete_page", { pageId: "p1" });
    expect(asked).toMatchObject({ done: false, monitors: 1 });
    expect(exists()).toBe(true);
    expect(
      await refused(owner, "delete_page", { pageId: "p1", confirm: "yes" }),
    ).toContain("shop");
    expect(exists()).toBe(true);
    expect(
      await run(owner, "delete_page", { pageId: "p1", confirm: "shop" }),
    ).toMatchObject({ done: true });
    expect(exists()).toBe(false);
  });

  it("is refused to a member's key even with the address", async () => {
    expect(
      await refused(caller("mem"), "delete_page", {
        pageId: "p1",
        confirm: "shop",
      }),
    ).toBe("Only the team's owner and admins delete pages.");
    expect(exists()).toBe(true);
  });
});

describe("the domain tools", () => {
  it("set, check and remove a page's own domain", async () => {
    const set = await run(owner, "set_custom_domain", {
      pageId: "p1",
      domain: "status.example.com",
    });
    expect(set.domain).toEqual({ domain: "status.example.com", live: true });
    const check = await run(owner, "check_custom_domain", { pageId: "p1" });
    expect(check.domain).toEqual({ domain: "status.example.com", live: true });
    expect(await run(owner, "remove_custom_domain", { pageId: "p1" })).toEqual({
      removed: true,
    });
    expect(
      (await run(owner, "check_custom_domain", { pageId: "p1" })).domain,
    ).toEqual({ domain: null, live: false });
  });
});

describe("the access tools", () => {
  it("read who can open a page and change it, without showing a password", async () => {
    const reading = await run(
      caller("u1", { write: false }),
      "get_page_access",
      {
        pageId: "p1",
      },
    );
    expect(reading).toMatchObject({ mode: "public" });
    expect(reading).not.toHaveProperty("viewers");
    expect(await run(owner, "get_page_access", { pageId: "p1" })).toMatchObject(
      { mode: "public", viewers: [] },
    );
    const set = await run(owner, "update_page_access", {
      pageId: "p1",
      password: "a shared secret",
    });
    expect(set).toMatchObject({ mode: "password", passwordProtected: true });
    const hash = handle.db
      .select()
      .from(statusPage)
      .where(eq(statusPage.id, "p1"))
      .get()?.passwordHash;
    expect(JSON.stringify(set)).not.toContain(hash!);
    const priv = await run(owner, "update_page_access", {
      pageId: "p1",
      private: true,
      addViewers: ["ana@partner.example"],
    });
    expect(priv).toMatchObject({
      mode: "private",
      passwordProtected: false,
      viewers: [{ email: "ana@partner.example" }],
    });
  });
});

describe("get_page_access", () => {
  it("lists the people on a private page for a write key, and leaves them out for a read key", async () => {
    await run(owner, "update_page_access", {
      pageId: "p1",
      private: true,
      viewerDomains: ["northwind.example"],
      addViewers: ["ana@partner.example"],
    });
    const reader = caller("u1", { write: false });
    const seen = await run(reader, "get_page_access", { pageId: "p1" });
    expect(seen).toMatchObject({
      mode: "private",
      viewerDomains: ["northwind.example"],
    });
    expect(seen).not.toHaveProperty("viewers");
    expect(JSON.stringify(seen)).not.toContain("ana@partner.example");
    const full = await run(owner, "get_page_access", { pageId: "p1" });
    expect(full.viewers).toMatchObject([{ email: "ana@partner.example" }]);
    const tool = accountTools(reader).find((t) => t.name === "get_page_access");
    expect(tool?.description).toContain("write key only");
  });

  it("takes people off a private page", async () => {
    await run(owner, "update_page_access", {
      pageId: "p1",
      private: true,
      addViewers: ["ana@partner.example"],
    });
    const after = await run(owner, "update_page_access", {
      pageId: "p1",
      removeViewers: ["ana@partner.example"],
    });
    expect(after).toMatchObject({ mode: "private", viewers: [] });
  });
});

describe("update_page and the location fields", () => {
  it("turn the locations off", async () => {
    expect(
      await run(owner, "update_page", { pageId: "p1", showLocations: false }),
    ).toMatchObject({ showLocations: false });
  });

  it("name the place each region's checks run from", async () => {
    expect(
      await run(owner, "update_page", {
        pageId: "p1",
        homePlaces: ["oslo"],
      }),
    ).toMatchObject({ homePlaces: ["oslo"] });
    expect(
      await refused(owner, "update_page", {
        pageId: "p1",
        homePlaces: ["oslo", "berlin"],
      }),
    ).toBe("Name one place for Europe.");
    expect(
      await run(owner, "update_page", { pageId: "p1", homePlaces: null }),
    ).toMatchObject({ homePlaces: null });
  });
});

describe("create_page and delete_page for an access token", () => {
  let n = 0;
  /** The caller an access token of a person on the team u1 signs in as. */
  function tokenCaller(
    person: string,
    scope: "read" | "read write" = "read write",
    appId: string | null = null,
  ): Caller {
    const now = Date.now();
    const id = ++n;
    handle.db
      .insert(oauthClient)
      .values({
        id: "oc",
        kind: "registered",
        name: "Agent",
        uri: null,
        redirectUris: JSON.stringify(["http://127.0.0.1/cb"]),
        applicationType: "native",
        createdAt: now,
        fetchedAt: null,
        expiresAt: null,
      })
      .onConflictDoNothing()
      .run();
    handle.db
      .insert(oauthGrant)
      .values({
        id: `og${id}`,
        clientId: "oc",
        userId: person,
        teamId: "u1",
        scope,
        appId,
        resource: "https://statoss.test/api/v1",
        createdAt: now,
        expiresAt: now + 86_400_000,
      })
      .run();
    const secret = `${ACCESS_PREFIX}mcp-pages-${id}`;
    handle.db
      .insert(oauthToken)
      .values({
        id: `ot${id}`,
        grantId: `og${id}`,
        kind: "access",
        tokenHash: hashSecret(secret),
        scope,
        createdAt: now,
        expiresAt: now + 3_600_000,
      })
      .run();
    return authenticate(
      new Request("https://statoss.test/api/v1/mcp", {
        headers: { authorization: `Bearer ${secret}` },
      }),
    );
  }
  const names = (who: Caller) =>
    callableTools(who)
      .filter((t) => !t.hidden)
      .map((t) => t.name);
  const pageCount = () => handle.db.select().from(statusPage).all().length;

  it("let the team's owner and an admin make a page and delete one with its address", async () => {
    for (const person of ["u1", "adm"]) {
      const who = tokenCaller(person);
      expect(names(who), person).toEqual(
        expect.arrayContaining(["create_page", "delete_page"]),
      );
      const made = await run(who, "create_page", { name: `By ${person}` });
      const asked = await run(who, "delete_page", { pageId: made.page.id });
      expect(asked).toMatchObject({ done: false });
      const gone = await run(who, "delete_page", {
        pageId: made.page.id,
        confirm: made.page.slug,
      });
      expect(gone).toMatchObject({ done: true });
    }
    expect(pageCount()).toBe(1);
  });

  it("refuse a member's token and a token that only reads", async () => {
    for (const who of [tokenCaller("mem"), tokenCaller("u1", "read")]) {
      expect(names(who)).not.toContain("create_page");
      expect(names(who)).not.toContain("delete_page");
      expect(await refused(who, "create_page", { name: "X" })).toBe(
        "This key can only read.",
      );
      expect(
        await refused(who, "delete_page", { pageId: "p1", confirm: "shop" }),
      ).toBe("This key can only read.");
    }
    expect(pageCount()).toBe(1);
  });

  it("do not offer them to a token held to an app, and cannot be called with it", async () => {
    handle.db
      .insert(app)
      .values({
        id: "ap1",
        teamId: "u1",
        num: 9001,
        name: "Web",
        slug: "web",
        createdAt: Date.now(),
      })
      .run();
    const held = tokenCaller("u1", "read write", "ap1");
    expect(held.write).toBe(true);
    for (const name of ["create_page", "delete_page", "update_page"])
      expect(names(held), name).not.toContain(name);
    expect(await refused(held, "create_page", { name: "X" })).toBe(
      "no tool create_page",
    );
    expect(
      await refused(held, "delete_page", { pageId: "p1", confirm: "shop" }),
    ).toBe("no tool delete_page");
    expect(pageCount()).toBe(1);
    expect(
      handle.db.select().from(statusPage).where(eq(statusPage.id, "p1")).get(),
    ).toBeDefined();
  });
});

describe("check_monitor", () => {
  it("says twelve presses a minute", () => {
    const tool = accountTools(owner).find((t) => t.name === "check_monitor");
    expect(tool?.description).toContain("twelve presses a minute");
    expect(tool?.description).not.toContain("ten presses");
  });
});

describe("the monitor and incident tools", () => {
  it("change, check and remove a monitor", async () => {
    const changed = await run(owner, "update_monitor", {
      pageId: "p1",
      monitorId: "m1",
      name: "Public API",
      groupName: "Backend",
    });
    expect(changed).toMatchObject({ name: "Public API", group: "Backend" });
    expect(
      await refused(owner, "update_monitor", {
        pageId: "p1",
        monitorId: "m1",
        type: "tcp",
      }),
    ).toContain("type cannot change");
    const checked = await run(owner, "check_monitor", {
      pageId: "p1",
      monitorId: "m1",
    });
    expect(checked.monitor.id).toBe("m1");
    expect(state.checked).toEqual(["m1"]);
    expect(
      await run(owner, "delete_monitor", { pageId: "p1", monitorId: "m1" }),
    ).toEqual({ removed: true });
    expect(
      handle.db.select().from(monitor).where(eq(monitor.id, "m1")).all(),
    ).toEqual([]);
    expect(
      await refused(owner, "delete_monitor", { pageId: "p1", monitorId: "m1" }),
    ).toBe("No such monitor on this page.");
  });

  it("order a page's monitors and its groups, and take group and position", async () => {
    const made = await run(owner, "create_monitor", {
      pageId: "p1",
      url: "https://b.example",
      group: "Website",
      position: 0,
    });
    expect(made).toMatchObject({ group: "Website", position: 0 });
    const third = await run(owner, "create_monitor", {
      pageId: "p1",
      url: "https://c.example",
    });
    const ids = (list: unknown) => (list as { id: string }[]).map((m) => m.id);
    expect(ids(await run(owner, "list_monitors", { pageId: "p1" }))).toEqual([
      made.id,
      "m1",
      third.id,
    ]);
    // No group first, then Website.
    expect(
      ids(
        await run(owner, "reorder_monitors", { pageId: "p1", groups: [null] }),
      ),
    ).toEqual(["m1", third.id, made.id]);
    expect(
      ids(
        await run(owner, "reorder_monitors", {
          pageId: "p1",
          monitorIds: [third.id, made.id, "m1"],
        }),
      ),
    ).toEqual([third.id, made.id, "m1"]);
    const moved = await run(owner, "update_monitor", {
      pageId: "p1",
      monitorId: "m1",
      position: 0,
    });
    expect(moved.position).toBe(0);
    expect(
      await refused(owner, "reorder_monitors", {
        pageId: "p1",
        monitorIds: ["m1"],
      }),
    ).toContain("has to name every monitor");
  });

  it("archive a monitor with update_monitor and list it with list_monitors archived", async () => {
    const archived = await run(owner, "update_monitor", {
      pageId: "p1",
      monitorId: "m1",
      archived: true,
    });
    expect(archived.archivedAt).not.toBeNull();
    expect(await run(owner, "list_monitors", { pageId: "p1" })).toEqual([]);
    const ids = (await run(owner, "list_monitors", {
      pageId: "p1",
      archived: true,
    })) as unknown as { id: string }[];
    expect(ids.map((m) => m.id)).toEqual(["m1"]);
    const back = await run(owner, "update_monitor", {
      pageId: "p1",
      monitorId: "m1",
      archived: false,
    });
    expect(back.archivedAt).toBeNull();
  });

  it("take the places and regions that run a monitor's checks", async () => {
    for (const name of ["create_monitor", "update_monitor"]) {
      const tool = accountTools(owner).find((t) => t.name === name);
      expect(
        Object.keys(tool?.inputSchema.properties as object),
        name,
      ).toContain("homePlaces");
    }
    const made = await run(owner, "create_monitor", {
      pageId: "p1",
      type: "http",
      name: "Site",
      url: "https://b.example",
      homePlaces: ["europe", "iad"],
    });
    expect(made.homePlaces).toEqual(["europe", "iad"]);
    const moved = await run(owner, "update_monitor", {
      pageId: "p1",
      monitorId: made.id,
      homePlaces: ["oslo"],
    });
    expect(moved.homePlaces).toEqual(["oslo"]);
    expect(
      await refused(owner, "update_monitor", {
        pageId: "p1",
        monitorId: made.id,
        homePlaces: ["mars"],
      }),
    ).toContain("mars is not a place to check from");
  });

  it("take a vendor's status page for a component", async () => {
    const tool = accountTools(owner).find((t) => t.name === "create_monitor");
    expect(Object.keys(tool?.inputSchema.properties as object)).toEqual(
      expect.arrayContaining(["vendorUrl", "vendorComponent"]),
    );
    const made = await run(owner, "create_monitor", {
      pageId: "p1",
      type: "component",
      name: "GitHub",
      vendorUrl: "https://www.githubstatus.com",
      vendorComponent: "Actions",
    });
    expect(made).toMatchObject({
      type: "component",
      vendorUrl: expect.stringContaining("githubstatus.com"),
      vendorComponent: "Actions",
    });
    const moved = await run(owner, "update_monitor", {
      pageId: "p1",
      monitorId: made.id,
      vendorComponent: "Pages",
    });
    expect(moved.vendorComponent).toBe("Pages");
  });

  it("edit an incident and its post-mortem, and delete it", async () => {
    const opened = await run(owner, "open_incident", {
      pageId: "p1",
      title: "Slow API",
      notify: false,
    });
    const edited = await run(owner, "update_incident", {
      pageId: "p1",
      incidentId: opened.id,
      title: "Slow checkout",
      impact: "major",
      postmortem: "A cache filled up.",
    });
    expect(edited).toMatchObject({
      title: "Slow checkout",
      impact: "major",
      postmortem: "A cache filled up.",
    });
    expect(
      await refused(owner, "update_incident", {
        pageId: "p1",
        incidentId: opened.id,
        impact: "huge",
      }),
    ).toContain("impact");
    expect(
      await run(owner, "delete_incident", {
        pageId: "p1",
        incidentId: opened.id,
      }),
    ).toEqual({ removed: true });
    expect(handle.db.select().from(incident).all()).toEqual([]);
  });

  it("end a maintenance window through post_update", async () => {
    const start = Date.now() - 60_000;
    handle.db
      .insert(incident)
      .values({
        id: "w1",
        pageId: "p1",
        kind: "maintenance",
        title: "Upgrade",
        status: "scheduled",
        impact: "none",
        startedAt: start,
        endsAt: start + 3_600_000,
      })
      .run();
    const ended = await run(owner, "post_update", {
      pageId: "p1",
      incidentId: "w1",
      status: "completed",
      notify: false,
    });
    expect(ended).toMatchObject({ status: "completed" });
    expect(ended.resolvedAt).not.toBeNull();
  });
});
