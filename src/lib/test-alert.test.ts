import { describe, expect, it } from "vitest";
import { testFailure } from "./test-alert";

describe("a failed test alert", () => {
  it("says what the answer means and what to do", () => {
    expect(testFailure("slack", "hooks.slack.com answered 404")).toBe(
      "Slack refused the test (404). The webhook may have been removed; make a new one in Slack and paste it here.",
    );
    expect(testFailure("pagerduty", "events.pagerduty.com answered 401")).toBe(
      "PagerDuty refused the test (401). Check the key or token.",
    );
    expect(testFailure("webhook", "example.com answered 301")).toBe(
      "Your webhook answered 301: the address has moved. Paste the new one here.",
    );
    expect(testFailure("discord", "discord.com answered 429")).toBe(
      "Discord is limiting sends (429). Try again in a minute.",
    );
    expect(testFailure("webhook", "example.com answered 500")).toBe(
      "Your webhook answered 500. Try again in a minute.",
    );
    expect(
      testFailure("email", "SMTP is not configured: SMTP_HOST is not set"),
    ).toBe("Email could not go out: this server has no mail settings.");
    expect(
      testFailure(
        "email",
        "bounced: smtp; 550 5.1.1 user unknown",
        "the last alert",
      ),
    ).toBe(
      "Email bounced the last alert (smtp; 550 5.1.1 user unknown). Check the address.",
    );
    expect(testFailure("email", "marked as spam", "the last alert")).toBe(
      "The last alert was marked as spam in that mailbox.",
    );
    expect(testFailure("ntfy", "timeout")).toBe(
      "ntfy did not take the test (timeout).",
    );
  });
});

describe("a failed test to Telegram, Pushover or Microsoft Teams", () => {
  it("says what the service said, in a sentence", () => {
    const telegram = (status: number, description: string) =>
      testFailure(
        "telegram",
        `api.telegram.org answered ${status}: ${description}`,
      );
    expect(telegram(400, "Bad Request: chat not found")).toBe(
      "Telegram says the chat was not found.",
    );
    expect(telegram(401, "Unauthorized")).toBe(
      "Telegram says the bot token is not valid.",
    );
    expect(telegram(403, "Forbidden: bot was blocked by the user")).toBe(
      "Telegram says the person blocked the bot.",
    );
    expect(telegram(403, "Forbidden: bot was kicked from the group chat")).toBe(
      "Telegram says the bot was removed from the chat.",
    );
    expect(
      telegram(403, "Forbidden: bot is not a member of the channel chat"),
    ).toBe("Telegram says the bot is not in the chat.");
    expect(
      telegram(403, "Forbidden: bot can't initiate conversation with a user"),
    ).toBe("Telegram says the person has not started a chat with the bot.");
    expect(
      telegram(
        400,
        "Bad Request: group chat was upgraded to a supergroup chat",
      ),
    ).toBe("Telegram says the group is now a supergroup with a new ID.");
    expect(
      telegram(
        400,
        "Bad Request: need administrator rights in the channel chat",
      ),
    ).toBe("Telegram says the bot may not post in the chat.");
    expect(telegram(400, "Bad Request: message is too long")).toBe(
      "Telegram refused the test (400). Check the bot token and chat ID.",
    );
    expect(testFailure("telegram", "api.telegram.org answered 429")).toBe(
      "Telegram is limiting sends (429). Try again in a minute.",
    );

    expect(
      testFailure(
        "pushover",
        "api.pushover.net answered 400: application token is invalid",
        "the last alert",
      ),
    ).toBe("Pushover says the application token is not valid.");
    expect(
      testFailure(
        "pushover",
        "api.pushover.net answered 400: user key is invalid",
      ),
    ).toBe("Pushover says the user key is not valid.");
    expect(testFailure("pushover", "api.pushover.net answered 429")).toBe(
      "Pushover says the application has sent all its messages for this month.",
    );
    expect(testFailure("pushover", "api.pushover.net answered 400")).toBe(
      "Pushover refused the test (400). Check the user key and application token.",
    );

    const host = "prod-21.westeurope.logic.azure.com";
    expect(testFailure("teams", `${host} answered 404`)).toBe(
      "Microsoft Teams says the workflow was not found.",
    );
    expect(testFailure("teams", `${host} answered 401`)).toBe(
      "Microsoft Teams says the workflow URL is not valid.",
    );
    expect(testFailure("teams", `${host} answered 502`)).toBe(
      "Microsoft Teams answered 502. Try again in a minute.",
    );
    expect(testFailure("teams", "timeout")).toBe(
      "Microsoft Teams did not take the test (timeout).",
    );
  });
});
