import { describe, expect, it, vi } from "vitest";
import { parseNewDestination, parseTarget } from "./destination-form";

const fields =
  (f: Record<string, string>) =>
  (name: string): string | null =>
    f[name] ?? null;

describe("a new destination from a form", () => {
  it("is nothing when no kind is picked or its field is left empty", () => {
    expect(parseNewDestination(fields({}))).toBeNull();
    expect(parseNewDestination(fields({ kind: "slack" }))).toBeNull();
  });

  it("checks each kind's field", () => {
    expect(
      parseNewDestination(
        fields({ kind: "slack", target: "https://example.com/x" }),
      ),
    ).toEqual({
      error: "A Slack webhook address starts with https://hooks.slack.com/.",
    });
    expect(
      parseNewDestination(
        fields({ kind: "webhook", target: "http://example.com/x" }),
      ),
    ).toEqual({ error: "The webhook address must use https." });
    expect(
      parseNewDestination(fields({ kind: "email", target: "nope" })),
    ).toEqual({ error: "That is not an email address." });
    expect(
      parseNewDestination(
        fields({ kind: "opsgenie", target: "k".repeat(201) }),
      ),
    ).toEqual({ error: "The Opsgenie key is too long." });
  });

  it("reads ntfy's token and Opsgenie's region", () => {
    expect(
      parseTarget(
        "ntfy",
        fields({ target: "https://ntfy.sh/acme", secret: "tok" }),
      ),
    ).toEqual({
      target: "https://ntfy.sh/acme",
      secret: "tok",
      eu: false,
      emergency: false,
    });
    expect(parseTarget("opsgenie", fields({ target: "k1", eu: "on" }))).toEqual(
      { target: "k1", secret: null, eu: true, emergency: false },
    );
  });
});

const TOKEN = "110201543:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw";
const APP = "azGDORePK8gMaC0QOYAMyEEuzJnyUi";
const USER = "uQiRzpo4DXghDmr9QzzfQu27cmVRsG";
const WORKFLOW =
  "https://prod-21.westeurope.logic.azure.com:443/workflows/0a1b/triggers/manual/paths/invoke?api-version=2016-06-01&sig=x";

describe("a Telegram chat from a form", () => {
  it("takes the bot's token and a chat's number or a channel's @name", () => {
    expect(
      parseTarget(
        "telegram",
        fields({ target: "-1001234567890", secret: ` ${TOKEN} ` }),
      ),
    ).toEqual({
      target: "-1001234567890",
      secret: TOKEN,
      eu: false,
      emergency: false,
    });
    expect(
      parseTarget(
        "telegram",
        fields({ target: "@northwind_status", secret: TOKEN }),
      ),
    ).toMatchObject({ target: "@northwind_status" });
  });

  it("says which field is wrong", () => {
    expect(parseTarget("telegram", fields({ target: "42" }))).toEqual({
      error: "Paste the bot token from @BotFather.",
    });
    expect(
      parseTarget("telegram", fields({ target: "42", secret: "nope" })),
    ).toEqual({
      error:
        "That is not a bot token. One looks like 110201543:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw.",
    });
    expect(
      parseTarget("telegram", fields({ target: "my chat", secret: TOKEN })),
    ).toEqual({
      error:
        "A chat ID is a number, such as -1001234567890, or a public channel's @name.",
    });
  });

  it("is asked for by its token alone, so a missing chat is said", () => {
    expect(
      parseNewDestination(fields({ kind: "telegram", secret: TOKEN })),
    ).toEqual({ error: "Type the chat ID." });
    expect(parseNewDestination(fields({ kind: "telegram" }))).toBeNull();
  });
});

describe("a Pushover user from a form", () => {
  it("takes the application's token, the user key, and the repeat", () => {
    expect(
      parseNewDestination(
        fields({
          kind: "pushover",
          target: USER,
          secret: APP,
          emergency: "on",
        }),
      ),
    ).toEqual({
      input: {
        kind: "pushover",
        target: USER,
        secret: APP,
        eu: false,
        emergency: true,
      },
    });
    expect(
      parseTarget("pushover", fields({ target: USER, secret: APP })),
    ).toMatchObject({ emergency: false });
  });

  it("says which field is wrong", () => {
    expect(parseTarget("pushover", fields({ target: USER }))).toEqual({
      error: "Paste the Pushover application token.",
    });
    expect(
      parseTarget("pushover", fields({ target: USER, secret: "short" })),
    ).toEqual({
      error: "A Pushover application token is 30 letters and digits.",
    });
    expect(
      parseTarget("pushover", fields({ target: "u-1", secret: APP })),
    ).toEqual({ error: "A Pushover user key is 30 letters and digits." });
  });
});

describe("a Teams workflow from a form", () => {
  it("takes the addresses a Teams channel subscriber may have", () => {
    expect(parseTarget("teams", fields({ target: WORKFLOW }))).toEqual({
      target: WORKFLOW,
      secret: null,
      eu: false,
      emergency: false,
    });
    expect(
      parseTarget(
        "teams",
        fields({
          target:
            "https://default0a1b.0d.environment.api.powerplatform.com:443/powerautomate/automations/direct/workflows/0a1b/triggers/manual/paths/invoke?sig=x",
        }),
      ),
    ).toMatchObject({ secret: null });
  });

  it("refuses any other address", () => {
    for (const target of [
      "https://example.com/workflows/1",
      WORKFLOW.replace("https:", "http:"),
      "https://user:pw@prod-1.westeurope.logic.azure.com/workflows/1",
    ])
      expect(parseTarget("teams", fields({ target }))).toEqual({
        error: "That is not a Teams workflow URL.",
      });
    expect(parseTarget("teams", fields({ target: "" }))).toEqual({
      error: "Paste the Teams workflow URL.",
    });
  });

  it("takes the journeys' stand-in only while it is set", () => {
    const standIn = "http://localhost:3223/workflows/journey";
    expect(parseTarget("teams", fields({ target: standIn }))).toEqual({
      error: "That is not a Teams workflow URL.",
    });
    vi.stubEnv("TEAMS_API_URL", "http://localhost:3223/");
    try {
      expect(parseTarget("teams", fields({ target: standIn }))).toMatchObject({
        target: standIn,
      });
      expect(
        parseTarget(
          "teams",
          fields({ target: "http://localhost:3223/hooks/x" }),
        ),
      ).toEqual({ error: "That is not a Teams workflow URL." });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
