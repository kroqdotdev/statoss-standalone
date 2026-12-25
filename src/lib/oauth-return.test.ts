import { describe, expect, it } from "vitest";
import {
  loginForOAuth,
  oauthParam,
  oauthQuery,
  oauthReturn,
  signupForOAuth,
} from "./oauth-return";
import { verifiedCallback } from "./signup-return";
import { twoFactorPath } from "./two-factor-path";

const QUERY =
  "response_type=code&client_id=abc&redirect_uri=http%3A%2F%2F127.0.0.1%3A47123%2Fcallback&state=s+1&scope=read+write";

describe("oauthReturn", () => {
  it("makes the consent page of a request's query", () => {
    expect(oauthReturn(QUERY)).toBe(`/oauth/authorize?${QUERY}`);
  });

  it("takes the first of a repeated parameter, as Next reads it", () => {
    expect(oauthReturn([QUERY, "client_id=other"])).toBe(
      `/oauth/authorize?${QUERY}`,
    );
  });

  it("keeps repeated parameters inside the query", () => {
    const two = "client_id=abc&resource=a&resource=b";
    expect(oauthReturn(two)).toBe(`/oauth/authorize?${two}`);
  });

  it.each([
    ["nothing", undefined],
    ["a number", 5],
    ["an empty string", ""],
    ["an empty list", []],
    ["a query without a client", "response_type=code&state=x"],
    ["an empty client", "client_id=&state=x"],
    ["a path with a client in its query", "/oauth/authorize?client_id=abc"],
    ["another site's address", "https://evil.test/?client_id=abc"],
    ["a protocol-relative address", "//evil.test/?client_id=abc"],
    ["a plain path", "/app"],
    ["a query too long to carry", `client_id=abc&x=${"a".repeat(4000)}`],
  ])("refuses %s", (_what, value) => {
    expect(oauthReturn(value)).toBeNull();
  });

  it("only ever returns a path on the consent page", () => {
    for (const value of [
      "client_id=abc&redirect=https://evil.test",
      "client_id=abc#//evil.test",
      "client_id=abc&next=/\\evil.test",
    ]) {
      const path = oauthReturn(value);
      expect(path?.startsWith("/oauth/authorize?client_id=abc")).toBe(true);
      expect(new URL(path!, "http://here.test").origin).toBe(
        "http://here.test",
      );
    }
  });
});

describe("the value carried to the login and sign-up pages", () => {
  const path = oauthReturn(QUERY)!;

  it("is the request's query, and nothing else", () => {
    expect(oauthQuery(path)).toBe(new URLSearchParams(QUERY).toString());
  });

  it("comes back as the same consent page from either page's link", () => {
    for (const link of [
      loginForOAuth(oauthQuery(path)),
      signupForOAuth(oauthQuery(path)),
    ]) {
      const url = new URL(link, "http://here.test");
      expect(oauthReturn(url.searchParams.get("oauth"))).toBe(path);
    }
    expect(loginForOAuth(QUERY).startsWith("/login?oauth=")).toBe(true);
    expect(signupForOAuth(QUERY).startsWith("/signup?oauth=")).toBe(true);
  });

  it("survives being put in a callback address and read back", () => {
    const callback = `/login?notice=verified&${oauthParam(path)}`;
    const url = new URL(callback, "http://here.test");
    expect(url.searchParams.get("notice")).toBe("verified");
    expect(oauthReturn(url.searchParams.get("oauth"))).toBe(path);
  });

  it("is kept by the two-factor step as a path on this site", () => {
    const next = new URL(twoFactorPath(path), "http://here.test");
    expect(next.pathname).toBe("/login/two-factor");
    expect(next.searchParams.get("next")).toBe(path);
  });
});

describe("verifiedCallback", () => {
  const path = oauthReturn(QUERY)!;

  it("is the plain notice when nothing is carried", () => {
    expect(verifiedCallback({})).toBe("/login?notice=verified");
  });

  it("carries the invitation as it always has", () => {
    expect(verifiedCallback({ invite: "inv_12345678" })).toBe(
      "/login?notice=verified&invite=inv_12345678",
    );
  });

  it("carries the consent page, which the login page then returns to", () => {
    const url = new URL(verifiedCallback({ oauth: path }), "http://here.test");
    expect(url.pathname).toBe("/login");
    expect(url.searchParams.get("notice")).toBe("verified");
    expect(oauthReturn(url.searchParams.get("oauth"))).toBe(path);
  });

  it("lets the invitation win over a consent page", () => {
    const callback = verifiedCallback({ invite: "inv_12345678", oauth: path });
    expect(callback).toBe("/login?notice=verified&invite=inv_12345678");
    expect(callback).not.toContain("oauth");
  });
});
