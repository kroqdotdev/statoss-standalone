import { describe, expect, it } from "vitest";
import {
  hostAllowed,
  hostOf,
  originAllowed,
  readOrigins,
  requestHost,
} from "./origins.ts";

describe("hostOf", () => {
  it("reads the host of an origin or a referrer, lower case, without port or path", () => {
    expect(hostOf("https://Shop.Example")).toBe("shop.example");
    expect(hostOf("https://shop.example:8443")).toBe("shop.example");
    expect(hostOf("https://shop.example/pricing?a=1#b")).toBe("shop.example");
    expect(hostOf("https://shop.example./")).toBe("shop.example");
    expect(hostOf("capacitor://localhost")).toBe("localhost");
  });

  it("takes the host after userinfo, which cannot make one site look like another", () => {
    expect(hostOf("https://shop.example@evil.example/")).toBe("evil.example");
  });

  it("names no host for null, files and what is not a URL", () => {
    expect(hostOf("null")).toBeNull();
    expect(hostOf("file:///home/me/index.html")).toBeNull();
    expect(hostOf("shop.example")).toBeNull();
    expect(hostOf("")).toBeNull();
  });
});

describe("requestHost", () => {
  it("reads Origin, else Referer, else says there is none", () => {
    expect(requestHost({ origin: "https://a.example" })).toBe("a.example");
    expect(
      requestHost({
        origin: "https://a.example",
        referer: "https://b.example/x",
      }),
    ).toBe("a.example");
    expect(requestHost({ referer: "https://b.example/x" })).toBe("b.example");
    expect(requestHost({ origin: "", referer: "" })).toBeUndefined();
    expect(requestHost({})).toBeUndefined();
  });

  it("keeps a null Origin as a request that names no usable host, not as none", () => {
    expect(requestHost({ origin: "null" })).toBeNull();
    expect(requestHost({ origin: "null", referer: "https://b.example/" })).toBe(
      null,
    );
  });
});

describe("hostAllowed", () => {
  it("matches an exact host", () => {
    expect(hostAllowed(["shop.example"], "shop.example")).toBe(true);
    expect(hostAllowed(["shop.example"], "www.shop.example")).toBe(false);
    expect(hostAllowed(["shop.example"], "evilshop.example")).toBe(false);
    expect(hostAllowed(["shop.example"], "shop.example.evil.example")).toBe(
      false,
    );
  });

  it("matches the hosts below a wildcard entry, not the entry's own host", () => {
    const list = ["*.shop.example"];
    expect(hostAllowed(list, "app.shop.example")).toBe(true);
    expect(hostAllowed(list, "a.b.shop.example")).toBe(true);
    expect(hostAllowed(list, "shop.example")).toBe(false);
    expect(hostAllowed(list, "evilshop.example")).toBe(false);
    expect(hostAllowed(list, "shop.example.evil.example")).toBe(false);
    expect(hostAllowed(list, "xshop.example")).toBe(false);
  });

  it("takes any entry of the list", () => {
    const list = ["shop.example", "*.shop.example", "localhost"];
    expect(hostAllowed(list, "shop.example")).toBe(true);
    expect(hostAllowed(list, "app.shop.example")).toBe(true);
    expect(hostAllowed(list, "localhost")).toBe(true);
    expect(hostAllowed(list, "example.com")).toBe(false);
  });
});

describe("originAllowed", () => {
  it("takes anything with an empty list, requests that name a website or not", () => {
    expect(originAllowed([], {})).toBe(true);
    expect(originAllowed([], { origin: "https://anywhere.example" })).toBe(
      true,
    );
    expect(originAllowed([], { origin: "null" })).toBe(true);
  });

  it("refuses an Origin that is not on a non-empty list", () => {
    const list = ["shop.example"];
    expect(originAllowed(list, { origin: "https://shop.example" })).toBe(true);
    expect(originAllowed(list, { origin: "https://evil.example" })).toBe(false);
  });

  it("goes by the Referer when there is no Origin", () => {
    const list = ["shop.example"];
    expect(originAllowed(list, { referer: "https://shop.example/a" })).toBe(
      true,
    );
    expect(originAllowed(list, { referer: "https://evil.example/a" })).toBe(
      false,
    );
  });

  it("lets the Origin decide when both come", () => {
    const list = ["shop.example"];
    expect(
      originAllowed(list, {
        origin: "https://evil.example",
        referer: "https://shop.example/",
      }),
    ).toBe(false);
    expect(
      originAllowed(list, {
        origin: "https://shop.example",
        referer: "https://evil.example/",
      }),
    ).toBe(true);
  });

  it("takes a request with neither header, as a server SDK sends it", () => {
    expect(originAllowed(["shop.example"], {})).toBe(true);
    expect(originAllowed(["shop.example"], { origin: "", referer: " " })).toBe(
      true,
    );
  });

  it("refuses a request whose website has no host, such as a sandboxed frame's null", () => {
    expect(originAllowed(["shop.example"], { origin: "null" })).toBe(false);
    expect(originAllowed(["shop.example"], { origin: "garbage" })).toBe(false);
  });
});

describe("readOrigins", () => {
  it("keeps the strings, lower case and trimmed, and drops the rest", () => {
    expect(
      readOrigins(["Shop.Example", " *.Example.com ", "", 4, null]),
    ).toEqual(["shop.example", "*.example.com"]);
  });

  it("reads anything but a list as none, so a missing column means any website", () => {
    expect(readOrigins(undefined)).toEqual([]);
    expect(readOrigins("shop.example")).toEqual([]);
    expect(readOrigins(null)).toEqual([]);
  });
});
