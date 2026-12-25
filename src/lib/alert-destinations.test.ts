import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { alertDestination, member, statusPage, user } from "@/db/schema";
import {
  accountDestinations,
  addDestination,
  destinationName,
  destinationOf,
  OWNER_EMAIL,
  pageDestinations,
  pagesByDestination,
  pageTicked,
  removeDestination,
  setDestinationPages,
  updateDestination,
  setMemberTicks,
  setPageTicks,
  tickedByPage,
  tickedMembers,
} from "./alert-destinations";
import { ensureOwnTeam } from "./teams";
import { testDb } from "./test-db";

const OWNER = "owner@example.com";

function withSecondPage() {
  const t = testDb();
  t.db
    .insert(statusPage)
    .values({ id: "p2", userId: "u1", name: "Acme", slug: "acme" })
    .run();
  return t;
}

describe("a page's destinations", () => {
  it("are the account's address and the ticked destinations", () => {
    const { db } = withSecondPage();
    const slack = addDestination(
      db,
      "u1",
      {
        kind: "slack",
        target: "https://hooks.slack.com/services/a",
        label: "#ops in Acme",
      },
      1,
    ).row;
    const pager = addDestination(
      db,
      "u1",
      { kind: "pagerduty", target: "key-1234" },
      2,
    ).row;
    setPageTicks(db, "u1", "p1", [slack.id, pager.id]);
    setPageTicks(db, "u1", "p2", [slack.id]);
    const page = { alertsEnabled: true, alertOwnerEmail: true };
    const p1 = pageTicked(db, "p1");
    expect(pageDestinations(page, OWNER, p1)).toEqual([
      { id: OWNER_EMAIL, kind: "email", to: OWNER },
      {
        id: slack.id,
        name: "#ops in Acme",
        kind: "slack",
        url: "https://hooks.slack.com/services/a",
      },
      {
        id: pager.id,
        name: "key ending 1234",
        kind: "pagerduty",
        key: "key-1234",
      },
    ]);
    expect(
      pageDestinations({ ...page, alertsEnabled: false }, OWNER, p1),
    ).toBeNull();
    expect(
      pageDestinations({ ...page, alertOwnerEmail: false }, OWNER, []),
    ).toEqual([]);
    expect(
      tickedByPage(db)
        .get("p2")
        ?.map((d) => d.id),
    ).toEqual([slack.id]);
    expect(pagesByDestination(db, "u1").get(slack.id)).toEqual(["p1", "p2"]);
  });

  it("send to one address once, in whatever letters it was ticked", () => {
    const { db } = testDb();
    const a = addDestination(
      db,
      "u1",
      { kind: "email", target: "Ops@Example.com" },
      1,
    ).row;
    const owner = addDestination(
      db,
      "u1",
      { kind: "email", target: "OWNER@example.com" },
      1,
    ).row;
    db.update(alertDestination)
      .set({ confirmedAt: new Date(1) })
      .run();
    setPageTicks(db, "u1", "p1", [a.id, owner.id]);
    expect(
      pageDestinations(
        { alertsEnabled: true, alertOwnerEmail: true },
        OWNER,
        pageTicked(db, "p1"),
      )?.map((d) => d.kind === "email" && d.to),
    ).toEqual([OWNER, "Ops@Example.com"]);
  });

  it("leave out an address still waiting for its link", () => {
    const { db } = testDb();
    const { row } = addDestination(
      db,
      "u1",
      { kind: "email", target: "ops@example.com" },
      1,
    );
    setPageTicks(db, "u1", "p1", [row.id]);
    expect(
      pageDestinations(
        { alertsEnabled: true, alertOwnerEmail: false },
        OWNER,
        pageTicked(db, "p1"),
      ),
    ).toEqual([]);
  });

  it("ignore ids that are not the account's", () => {
    const { db } = testDb();
    setPageTicks(db, "u1", "p1", ["someone-else"]);
    setDestinationPages(db, "u1", "nothing", ["p1"]);
    expect(pageTicked(db, "p1")).toEqual([]);
  });
});

describe("team members on a page's alerts", () => {
  it("go out while ticked and on the team, once per address, the owner never as a member", () => {
    const handle = testDb();
    const { db } = handle;
    ensureOwnTeam(db, { id: "u1", name: "Owner" });
    for (const [id, email] of [
      ["u2", "bo@x.test"],
      ["u3", "cy@x.test"],
      ["u4", "stranger@x.test"],
    ])
      db.insert(user).values({ id, name: id, email }).run();
    for (const id of ["u2", "u3"])
      db.insert(member)
        .values({
          id: `m-${id}`,
          organizationId: "u1",
          userId: id,
          role: "member",
          createdAt: new Date(1),
        })
        .run();
    const page = { id: "p1", userId: "u1" };
    // A stranger and the owner are not boxes.
    setMemberTicks(db, page, ["u2", "u3", "u4", "u1"]);
    expect(tickedMembers(db, "p1").sort()).toEqual(["u2", "u3"]);
    // Cy's address is also a destination ticked here: one email, not two.
    const cy = addDestination(
      db,
      "u1",
      { kind: "email", target: "CY@x.test" },
      1,
    ).row;
    db.update(alertDestination)
      .set({ confirmedAt: new Date(1) })
      .run();
    setPageTicks(db, "u1", "p1", [cy.id]);
    const to = (
      pageDestinations(
        { alertsEnabled: true, alertOwnerEmail: true },
        OWNER,
        tickedByPage(db, ["p1"]).get("p1") ?? [],
      ) ?? []
    ).map((d) => (d.kind === "email" ? [d.id, d.to] : [d.id]));
    expect(to).toEqual([
      [OWNER_EMAIL, OWNER],
      [cy.id, "CY@x.test"],
      ["member:u2", "bo@x.test"],
    ]);
    // Bo leaves the team: his tick no longer sends.
    db.delete(member).where(eq(member.userId, "u2")).run();
    expect((tickedByPage(db, ["p1"]).get("p1") ?? []).map((d) => d.id)).toEqual(
      [cy.id, "member:u3"],
    );
  });
});

describe("adding a destination", () => {
  it("finds the one already there instead of making a second", () => {
    const { db } = testDb();
    const first = addDestination(
      db,
      "u1",
      { kind: "email", target: "Ops@Example.com" },
      1,
    );
    const again = addDestination(
      db,
      "u1",
      { kind: "email", target: "ops@example.com" },
      2,
    );
    expect(first.created).toBe(true);
    expect(again).toMatchObject({ created: false, row: { id: first.row.id } });
    expect(accountDestinations(db, "u1")).toHaveLength(1);
  });

  it("gives a Slack channel connected again its new webhook", () => {
    const { db } = testDb();
    const first = addDestination(
      db,
      "u1",
      {
        kind: "slack",
        target: "https://hooks.slack.com/services/old",
        label: "#ops in Acme",
        externalId: "T1:C1",
      },
      1,
    ).row;
    const again = addDestination(
      db,
      "u1",
      {
        kind: "slack",
        target: "https://hooks.slack.com/services/new",
        label: "#ops in Acme",
        externalId: "T1:C1",
      },
      2,
    );
    expect(again.created).toBe(false);
    expect(accountDestinations(db, "u1")).toMatchObject([
      { id: first.id, target: "https://hooks.slack.com/services/new" },
    ]);
  });

  it("leaves one found as it is, for the other pages that use it", () => {
    const { db } = testDb();
    const first = addDestination(
      db,
      "u1",
      { kind: "ntfy", target: "https://ntfy.sh/acme", secret: "tok" },
      1,
    ).row;
    addDestination(
      db,
      "u1",
      { kind: "ntfy", target: "https://ntfy.sh/acme", secret: null },
      2,
    );
    expect(accountDestinations(db, "u1")).toMatchObject([
      { id: first.id, secret: "tok" },
    ]);
  });

  it("mints a webhook secret and confirms everything but email at once", () => {
    const { db } = testDb();
    const hook = addDestination(
      db,
      "u1",
      { kind: "webhook", target: "https://example.com/hook" },
      5,
    ).row;
    expect(hook.secret).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(hook.confirmedAt?.getTime()).toBe(5);
    expect(hook.token).toBeNull();
  });

  it("is removed from every page with it", () => {
    const { db } = withSecondPage();
    const { row } = addDestination(
      db,
      "u1",
      { kind: "discord", target: "https://discord.com/api/webhooks/1" },
      1,
    );
    setDestinationPages(db, "u1", row.id, ["p1", "p2"]);
    expect(removeDestination(db, "u9", row.id)).toBe(false);
    expect(removeDestination(db, "u1", row.id)).toBe(true);
    expect(pageTicked(db, "p1")).toEqual([]);
    expect(pageTicked(db, "p2")).toEqual([]);
  });
});

describe("naming a destination", () => {
  it("says the label, the address, the host, or a key's last four", () => {
    expect(
      destinationName({
        kind: "slack",
        target: "https://hooks.slack.com/x",
        label: "#ops in Acme",
      }),
    ).toBe("#ops in Acme");
    expect(
      destinationName({
        kind: "webhook",
        target: "https://example.com/secret-path",
        label: null,
      }),
    ).toBe("example.com");
    expect(
      destinationName({ kind: "opsgenie", target: "abcd-9876", label: null }),
    ).toBe("key ending 9876");
  });
});

const BOT = "110201543:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw";
const APP = "azGDORePK8gMaC0QOYAMyEEuzJnyUi";
const USER = "uQiRzpo4DXghDmr9QzzfQu27cmVRsG";
const WORKFLOW =
  "https://prod-21.westeurope.logic.azure.com/workflows/0a1b/triggers/manual/paths/invoke?sig=x";

describe("Telegram, Pushover and Microsoft Teams destinations", () => {
  function three(db: ReturnType<typeof testDb>["db"]) {
    return {
      telegram: addDestination(
        db,
        "u1",
        { kind: "telegram", target: "-1001234567890", secret: BOT },
        1,
      ).row,
      pushover: addDestination(
        db,
        "u1",
        { kind: "pushover", target: USER, secret: APP, emergency: true },
        2,
      ).row,
      teams: addDestination(db, "u1", { kind: "teams", target: WORKFLOW }, 3)
        .row,
    };
  }

  it("go out, confirmed at once, named without their tokens", () => {
    const { db } = testDb();
    const { telegram, pushover, teams } = three(db);
    setPageTicks(db, "u1", "p1", [telegram.id, pushover.id, teams.id]);
    const page = { alertsEnabled: true, alertOwnerEmail: false };
    expect(pageDestinations(page, OWNER, pageTicked(db, "p1"))).toEqual([
      {
        id: telegram.id,
        name: "chat -1001234567890",
        kind: "telegram",
        chatId: "-1001234567890",
        token: BOT,
      },
      {
        id: pushover.id,
        name: `user key ending ${USER.slice(-4)}`,
        kind: "pushover",
        user: USER,
        token: APP,
        emergency: true,
      },
      {
        id: teams.id,
        name: "prod-21.westeurope.logic.azure.com",
        kind: "teams",
        url: WORKFLOW,
      },
    ]);
    for (const row of [telegram, pushover, teams]) {
      expect(destinationName(row)).not.toContain(BOT);
      expect(destinationName(row)).not.toContain(APP);
    }
    expect(destinationName({ ...telegram, target: "@acme_status" })).toBe(
      "@acme_status",
    );
  });

  it("take the repeat only on Pushover", () => {
    const { db } = testDb();
    const teams = addDestination(
      db,
      "u1",
      { kind: "teams", target: WORKFLOW, emergency: true },
      1,
    ).row;
    expect(teams.emergency).toBe(false);
  });

  it("are the same chat through the same bot, and another through another", () => {
    const { db } = testDb();
    const { telegram } = three(db);
    const again = addDestination(
      db,
      "u1",
      { kind: "telegram", target: "-1001234567890", secret: BOT },
      4,
    );
    expect(again).toMatchObject({ created: false, row: { id: telegram.id } });
    const other = addDestination(
      db,
      "u1",
      {
        kind: "telegram",
        target: "-1001234567890",
        secret: "220201543:BBHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw",
      },
      5,
    );
    expect(other.created).toBe(true);
  });

  it("keep the saved token when a change leaves it out", () => {
    const { db } = testDb();
    const { telegram, pushover } = three(db);
    updateDestination(db, telegram, { target: "-42", secret: null });
    updateDestination(db, pushover, {
      target: USER,
      secret: "bzGDORePK8gMaC0QOYAMyEEuzJnyUi",
      emergency: false,
    });
    expect(
      accountDestinations(db, "u1").map((d) => [
        d.kind,
        d.target,
        d.secret,
        d.emergency,
      ]),
    ).toEqual([
      ["telegram", "-42", BOT, false],
      ["pushover", USER, "bzGDORePK8gMaC0QOYAMyEEuzJnyUi", false],
      ["teams", WORKFLOW, null, false],
    ]);
  });

  it("are not used without their token", () => {
    const { db } = testDb();
    const { telegram } = three(db);
    expect(destinationOf({ ...telegram, secret: null })).toBeNull();
  });
});
