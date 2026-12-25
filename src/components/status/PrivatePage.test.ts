import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PrivatePage } from "./PrivatePage";

/** A private page's sign-in: a mailed link only on a server that sends mail. */

function html(props: Partial<Parameters<typeof PrivatePage>[0]>) {
  return renderToStaticMarkup(
    PrivatePage({
      name: "Acme",
      logoUrl: null,
      action: "/s/acme/unlock",
      notice: null,
      networks: false,
      ...props,
    }) as React.ReactElement,
  );
}

describe("the private page's sign-in", () => {
  it("asks for an address when the server sends mail", () => {
    expect(html({})).toContain('type="email"');
  });

  it("says no link can be sent without mail, and keeps the network way in", () => {
    const page = html({ mailOn: false, networks: true });
    expect(page).not.toContain('type="email"');
    expect(page).toContain("sends no email");
    expect(page).toContain("Open from this network");
  });
});
