import { describe, expect, it } from "vitest";
import { siteName } from "./address";

describe("naming a site from its address", () => {
  it("takes the name before the domain's ending", () => {
    expect(siteName("https://api.northwind.com/health")).toBe("Northwind");
    expect(siteName("www.acme.io")).toBe("Acme");
    expect(siteName("shop.acme.co.uk")).toBe("Acme");
    expect(siteName("acme.co.uk")).toBe("Acme");
    expect(siteName("localhost:3000")).toBe("Localhost");
  });

  it("gives nothing for an IP address or no host", () => {
    expect(siteName("192.168.1.10")).toBe("");
    expect(siteName("http://[::1]/")).toBe("");
    expect(siteName("")).toBe("");
  });
});
