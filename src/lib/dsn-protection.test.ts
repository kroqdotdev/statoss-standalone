import { describe, expect, it } from "vitest";
import { APP_RATE_PER_MINUTE as INTAKE_APP_RATE } from "../../intake/limits";
import {
  ALLOWED_WEBSITES_MAX,
  APP_RATE_PER_MINUTE,
  KEY_RATE_MAX,
  appErrorCap,
  cleanAppShare,
  cleanKeyRate,
  cleanWebsite,
  cleanWebsites,
  keyProtectionDetail,
  protectionSummary,
} from "./dsn-protection";

describe("the app's rate", () => {
  it("is the same here as in intake, which cannot import it", () => {
    expect(APP_RATE_PER_MINUTE).toBe(INTAKE_APP_RATE);
    expect(KEY_RATE_MAX).toBe(INTAKE_APP_RATE);
  });
});

describe("cleanWebsite", () => {
  it("keeps a host name in lower case, with an optional leading wildcard", () => {
    expect(cleanWebsite("widgets.example")).toBe("widgets.example");
    expect(cleanWebsite("Widgets.EXAMPLE")).toBe("widgets.example");
    expect(cleanWebsite("*.widgets.example")).toBe("*.widgets.example");
    expect(cleanWebsite("localhost")).toBe("localhost");
    expect(cleanWebsite("127.0.0.1")).toBe("127.0.0.1");
  });

  it("cuts a pasted address down to its host", () => {
    expect(cleanWebsite("https://widgets.example")).toBe("widgets.example");
    expect(
      cleanWebsite("https://app.widgets.example:8443/dashboard?x=1#top"),
    ).toBe("app.widgets.example");
    expect(cleanWebsite("widgets.example:3000")).toBe("widgets.example");
    expect(cleanWebsite("widgets.example/")).toBe("widgets.example");
    expect(cleanWebsite("https://*.widgets.example")).toBe("*.widgets.example");
    expect(cleanWebsite("widgets.example.")).toBe("widgets.example");
  });

  it("writes an accented name the way a browser sends it", () => {
    expect(cleanWebsite("bücher.example")).toBe("xn--bcher-kva.example");
  });

  it("refuses a wildcard for a public suffix, which would allow every site under it", () => {
    for (const bad of [
      "*.co.uk",
      "*.com.au",
      "*.com",
      "*.uk",
      "https://*.co.uk/",
      "*.CO.UK",
    ])
      expect(cleanWebsite(bad), bad).toBeNull();
  });

  it("keeps a wildcard for a hosting platform's domain, where preview deployments sit", () => {
    expect(cleanWebsite("*.vercel.app")).toBe("*.vercel.app");
    expect(cleanWebsite("*.netlify.app")).toBe("*.netlify.app");
    expect(cleanWebsite("*.github.io")).toBe("*.github.io");
  });

  it("keeps a wildcard for a site below a public suffix", () => {
    expect(cleanWebsite("*.example.co.uk")).toBe("*.example.co.uk");
    expect(cleanWebsite("*.kroq.github.io")).toBe("*.kroq.github.io");
    expect(cleanWebsite("*.myapp.vercel.app")).toBe("*.myapp.vercel.app");
    expect(cleanWebsite("*.localhost")).toBe("*.localhost");
  });

  it("allows the suffix as an exact host, which is one name", () => {
    expect(cleanWebsite("github.io")).toBe("github.io");
    expect(cleanWebsite("example.co.uk")).toBe("example.co.uk");
  });

  it("refuses what is not a host name", () => {
    for (const bad of [
      "",
      "   ",
      "*",
      "*.",
      "a.*.com",
      "*widgets.example",
      "not a site",
      "a@b.cc",
      "user@widgets.example",
      "-a.com",
      "a..com",
      "[::1]",
      "example",
      "a_b.com",
      "x".repeat(64) + ".com",
    ])
      expect(cleanWebsite(bad), bad).toBeNull();
  });
});

describe("cleanWebsites", () => {
  it("reads lines, commas and spaces, once each", () => {
    expect(
      cleanWebsites(
        "widgets.example\n*.widgets.example, Widgets.example  localhost;\n\n",
      ),
    ).toEqual(["widgets.example", "*.widgets.example", "localhost"]);
  });

  it("takes a list of strings too", () => {
    expect(cleanWebsites(["widgets.example", "https://a.example/x"])).toEqual([
      "widgets.example",
      "a.example",
    ]);
  });

  it("is empty for any website", () => {
    expect(cleanWebsites("")).toEqual([]);
    expect(cleanWebsites(" \n ")).toEqual([]);
    expect(cleanWebsites([])).toEqual([]);
  });

  it("says why a wildcard for a public suffix is refused", () => {
    expect(cleanWebsites("widgets.example\n*.co.uk")).toEqual({
      error:
        "*.co.uk would allow every site under co.uk. Use a name like example.co.uk.",
    });
    expect(cleanWebsites("*.com.au")).toEqual({
      error:
        "*.com.au would allow every site under com.au. Use a name like example.com.au.",
    });
    expect(cleanWebsites("*.example.co.uk, example.co.uk")).toEqual([
      "*.example.co.uk",
      "example.co.uk",
    ]);
  });

  it("names the entry it cannot read", () => {
    expect(cleanWebsites("widgets.example\nnot a site")).toEqual({
      error:
        '"not" is not a website. Use a name like example.com, or *.example.com for the sites below it.',
    });
    expect(cleanWebsites(["ok.example", "a@b.cc"])).toMatchObject({
      error: expect.stringContaining('"a@b.cc"'),
    });
  });

  it("says to leave the list empty rather than take a bare star", () => {
    expect(cleanWebsites("*")).toEqual({
      error: "Leave the list empty to allow any website.",
    });
  });

  it("takes up to 50", () => {
    const many = (n: number) =>
      Array.from({ length: n }, (_, i) => `site${i}.example`);
    expect(cleanWebsites(many(ALLOWED_WEBSITES_MAX))).toHaveLength(50);
    expect(cleanWebsites(many(ALLOWED_WEBSITES_MAX + 1))).toEqual({
      error: "List at most 50 websites.",
    });
  });
});

describe("cleanKeyRate", () => {
  it("takes a whole number from 10 to 1,200", () => {
    expect(cleanKeyRate(10)).toBe(10);
    expect(cleanKeyRate(300)).toBe(300);
    expect(cleanKeyRate(1_200)).toBe(1_200);
  });

  it("refuses the rest", () => {
    for (const bad of [0, 9, 1_201, -1, 1.5, Number.NaN, Infinity])
      expect(cleanKeyRate(bad), String(bad)).toEqual({
        error: "Events a minute is a whole number from 10 to 1,200.",
      });
  });
});

describe("cleanAppShare", () => {
  it("takes a whole percent from 1 to 100", () => {
    expect(cleanAppShare(1)).toBe(1);
    expect(cleanAppShare(50)).toBe(50);
    expect(cleanAppShare(100)).toBe(100);
  });

  it("refuses the rest", () => {
    for (const bad of [0, 101, -5, 0.5, Number.NaN])
      expect(cleanAppShare(bad), String(bad)).toEqual({
        error: "The share is a whole number of percent from 1 to 100.",
      });
  });
});

describe("appErrorCap", () => {
  it("is the share of the team's monthly quota", () => {
    expect(appErrorCap(500_000, 50)).toBe(250_000);
    expect(appErrorCap(5_000, 1)).toBe(50);
    expect(appErrorCap(10, 1)).toBe(1);
  });

  it("is none for a full share or a team without a quota", () => {
    expect(appErrorCap(500_000, 100)).toBeNull();
    expect(appErrorCap(0, 50)).toBeNull();
  });
});

describe("protectionSummary", () => {
  it("says where a key works and how much it may send", () => {
    expect(protectionSummary([], 1200)).toBe("Any website, 1,200 a minute");
    expect(
      protectionSummary(["widgets.example", "*.widgets.example"], 300),
    ).toBe("widgets.example, *.widgets.example, 300 a minute");
    expect(protectionSummary(["a.example", "b.example", "c.example"], 10)).toBe(
      "a.example, b.example, c.example, 10 a minute",
    );
    expect(
      protectionSummary(
        ["a.example", "b.example", "c.example", "d.example"],
        10,
      ),
    ).toBe("a.example, b.example, c.example and 1 more, 10 a minute");
  });
});

describe("keyProtectionDetail", () => {
  it("says the label, the websites and the rate", () => {
    expect(
      keyProtectionDetail({
        label: "Site",
        allowedOrigins: ["widgets.example", "*.example.com"],
        ratePerMinute: 300,
      }),
    ).toBe("Site: widgets.example, *.example.com, 300 a minute");
    expect(
      keyProtectionDetail({
        label: "Key",
        allowedOrigins: [],
        ratePerMinute: 1200,
      }),
    ).toBe("Key: any website, 1200 a minute");
  });
});
