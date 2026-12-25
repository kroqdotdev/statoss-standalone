import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SubscribeForm } from "./SubscribeForm";

/** The subscribe box: an email box only on a server that sends mail. */

const feeds = {
  rss: "/s/acme/feed.xml",
  atom: "/s/acme/feed.atom",
  calendar: "webcal://status.example.com/s/acme/maintenance.ics",
};

function html(props: Partial<Parameters<typeof SubscribeForm>[0]>) {
  return renderToStaticMarkup(
    SubscribeForm({
      action: "/s/acme/subscribe",
      notice: null,
      feeds,
      ...props,
    }) as React.ReactElement,
  );
}

describe("the subscribe box", () => {
  it("has the email box when the server sends mail", () => {
    const page = html({ channelAction: "/s/acme/subscribe/channel" });
    expect(page).toContain('type="email"');
    expect(page).toContain("Discord or Teams");
    expect(page).toContain("feed.xml");
  });

  it("leaves the email box out without mail, and keeps the channels and feeds", () => {
    const page = html({
      emailOn: false,
      slackAction: "/s/acme/subscribe/slack",
      channelAction: "/s/acme/subscribe/channel",
    });
    expect(page).not.toContain('type="email"');
    expect(page).not.toContain("by email");
    expect(page).toContain("Add to Slack");
    expect(page).toContain("Discord or Teams");
    expect(page).toContain("maintenance.ics");
  });

  it("is the feeds alone without mail and without channels", () => {
    const page = html({ emailOn: false });
    expect(page).not.toContain("<form");
    expect(page).toContain("feed.atom");
    expect(page).toContain("your calendar");
  });
});
