import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pageFrom } from "../mail";
import {
  confirmSubscriptionMessage,
  incidentMessage,
  maintenanceReminderMessage,
  renderSubscriberMail,
} from "./subscriber";

const page = { name: "Northwind", url: "https://northwind.example.net" };
const START = Date.UTC(2026, 8, 27, 16, 23);
const HOUR = 3600_000;

beforeEach(() => vi.stubEnv("MAIL_FROM", "status@example.net"));
afterEach(() => vi.unstubAllEnvs());

describe("subscriber mail", () => {
  it("links an update to the incident's own page", () => {
    const m = incidentMessage(
      page,
      {
        id: "i1",
        title: "Checkout is down",
        kind: "incident",
        startedAt: START,
        endsAt: null,
      },
      { status: "identified", body: "A fix is rolling out.", createdAt: START },
    );
    expect(m.url).toBe("https://northwind.example.net/incidents/i1");
    expect(m.subject).toBe("Northwind: Checkout is down (identified)");
    expect(m.paragraphs.at(-1)).toBe(
      "Status: Identified. Posted 27 Sep 16:23 UTC.",
    );
  });

  it("says when maintenance starts and ends, and names the work in the subject", () => {
    const window = {
      id: "w1",
      title: "Database upgrade",
      kind: "maintenance" as const,
      startedAt: START,
      endsAt: START + 2 * HOUR,
    };
    const scheduled = incidentMessage(page, window, {
      status: "scheduled",
      body: "Writes pause briefly.",
      createdAt: START - 48 * HOUR,
    });
    expect(scheduled.subject).toBe(
      "Northwind maintenance: Database upgrade, 27 Sep 16:23 UTC",
    );
    expect(scheduled.paragraphs).toContain(
      "Planned for 27 Sep, 16:23 to 18:23 UTC.",
    );
    const later = incidentMessage(
      page,
      { ...window, notifiedAt: START - 48 * HOUR },
      { status: "scheduled", body: "Running late.", createdAt: START + HOUR },
    );
    expect(later.subject).toBe(
      "Northwind maintenance: Database upgrade (update)",
    );
    const done = incidentMessage(page, window, {
      status: "completed",
      body: "Done.",
      createdAt: START + 2 * HOUR,
    });
    expect(done.subject).toBe(
      "Northwind maintenance: Database upgrade (completed)",
    );
    expect(done.paragraphs.join(" ")).not.toContain("Planned for");
    expect(maintenanceReminderMessage(page, window, "day").subject).toBe(
      "Northwind: Database upgrade starts in 24 hours",
    );
    expect(maintenanceReminderMessage(page, window).subject).toBe(
      "Northwind: Database upgrade starts in an hour",
    );
    expect(
      maintenanceReminderMessage(
        page,
        { ...window, endsAt: START + 30 * HOUR },
        "hour",
      ).paragraphs,
    ).toEqual(["Planned for 27 Sep, 16:23 to 28 Sep, 22:23 UTC."]);
  });

  it("asks to confirm for incidents, maintenance and recoveries", () => {
    const mail = confirmSubscriptionMessage(page, "https://x/confirm", [], {
      name: "Northwind",
      logoUrl: null,
    });
    expect(mail.text).toContain(
      "Confirm it to get an email about incidents, planned maintenance and recoveries.",
    );
  });

  it("sends as the page, keeping the header safe", () => {
    expect(pageFrom("Northwind")).toBe(
      '"Northwind status" <status@example.net>',
    );
    expect(pageFrom("Acme Status")).toBe('"Acme Status" <status@example.net>');
    expect(pageFrom('Evil" <x@y>\r\nBcc: z')).toBe(
      '"Evil xy Bcc: z status" <status@example.net>',
    );
    expect(pageFrom("")).toBe('"StatOSS" <status@example.net>');
    expect(pageFrom("support@paypal.com")).toBe(
      '"supportpaypal.com status" <status@example.net>',
    );
    expect(pageFrom("\u202eemaN")).toBe('"emaN status" <status@example.net>');
    expect(pageFrom("a".repeat(59) + "🙂🙂")).toBe(
      `"${"a".repeat(59)}🙂 status" <status@example.net>`,
    );
  });

  it("ends with an unsubscribe link, and the same words in the text version", () => {
    const mail = renderSubscriberMail(
      {
        subject: "Northwind: Checkout is down (identified)",
        heading: "Checkout is down",
        paragraphs: ["A fix is rolling out."],
        url: "https://northwind.example.net/incidents/i1",
      },
      "https://example.net/unsubscribe?token=a&b",
      page,
    );
    expect(mail.html).toContain(
      'You subscribed on the Northwind status page. <a href="https://example.net/unsubscribe?token=a&amp;b"',
    );
    expect(mail.html).toContain(">Unsubscribe</a>");
    expect(mail.text.split("\n").at(-1)).toBe(
      "You subscribed on the Northwind status page. Unsubscribe: https://example.net/unsubscribe?token=a&b",
    );
  });
});
