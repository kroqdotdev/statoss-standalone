import { afterEach, describe, expect, it, vi } from "vitest";
import {
  edgeClientAddress,
  visitorAddress,
  visitorKey,
} from "./trusted-proxies";

const req = (headers: Record<string, string>) =>
  new Request("https://example.test/", { headers });

describe("visitorAddress", () => {
  it("takes the address Cloudflare saw, whatever the client prepended", () => {
    expect(
      visitorAddress(
        req({ "x-forwarded-for": "1.1.1.1, 203.0.113.9, 104.16.1.1" }),
      ),
    ).toBe("203.0.113.9");
    expect(
      visitorAddress(req({ "x-forwarded-for": "2001:db8::5, 2606:4700::1" })),
    ).toBe("2001:db8::5");
  });

  it("takes a direct visitor's own address and ignores forgeable headers", () => {
    expect(
      visitorAddress(
        req({
          "x-forwarded-for": "198.51.100.7",
          "cf-connecting-ip": "9.9.9.9",
          "x-real-ip": "8.8.8.8",
        }),
      ),
    ).toBe("198.51.100.7");
    expect(visitorAddress(req({}))).toBe("unknown");
  });
});

describe("visitorKey", () => {
  const key = (ip: string) => visitorKey(req({ "x-forwarded-for": ip }));

  it("keeps an IPv4 address as it is", () => {
    expect(key("203.0.113.9")).toBe("203.0.113.9");
    expect(key("::ffff:203.0.113.9")).toBe("203.0.113.9");
  });

  it("counts an IPv6 address as its /64, however it is written", () => {
    expect(key("2001:db8:1:2::5")).toBe("2001:db8:1:2::/64");
    expect(key("2001:0db8:0001:0002:ffff:0:0:9")).toBe("2001:db8:1:2::/64");
    expect(key("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(key("::1")).toBe("0:0:0:0::/64");
    expect(key("64:ff9b:1:2::192.0.2.1")).toBe("64:ff9b:1:2::/64");
  });

  it("leaves an unknown visitor unknown", () => {
    expect(visitorKey(req({}))).toBe("unknown");
  });
});

describe("TRUSTED_PROXIES", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.resetModules();
  });

  /** The module as a server with these proxies loads it. */
  async function withProxies(value: string) {
    vi.stubEnv("TRUSTED_PROXIES", value);
    vi.resetModules();
    return import("./trusted-proxies");
  }

  it("skips the proxies it names, as addresses and as ranges", async () => {
    const chain = { "x-forwarded-for": "203.0.113.9, 10.1.2.3, 192.0.2.7" };
    expect(visitorAddress(req(chain))).toBe("192.0.2.7");
    const m = await withProxies("10.0.0.0/8, 192.0.2.7, 2001:db8::1");
    expect(m.visitorAddress(req(chain))).toBe("203.0.113.9");
    expect(
      m.visitorAddress(
        req({ "x-forwarded-for": "2001:db8::2, 2001:db8::1, 10.0.0.1" }),
      ),
    ).toBe("2001:db8::2");
    expect(m.trustedProxies()).toEqual([
      ...m.CLOUDFLARE_RANGES,
      "10.0.0.0/8",
      "192.0.2.7",
      "2001:db8::1",
    ]);
  });

  it("says which entry is no address, and keeps the others", async () => {
    const said = vi.spyOn(console, "warn").mockImplementation(() => {});
    const m = await withProxies("proxy.example, 10.0.0.1");
    expect(said).toHaveBeenCalledWith(expect.stringContaining("proxy.example"));
    expect(
      m.visitorAddress(req({ "x-forwarded-for": "203.0.113.9, 10.0.0.1" })),
    ).toBe("203.0.113.9");
  });
});

describe("edgeClientAddress", () => {
  afterEach(() => vi.unstubAllEnvs());

  const address = (chain: string) =>
    edgeClientAddress(new Headers({ "x-forwarded-for": chain }));

  it("is unknown without a proxy, whose header is the visitor's own", () => {
    vi.stubEnv("APP_URL", "http://status.example.test");
    expect(address("203.0.113.9")).toBeNull();
    vi.stubEnv("TRUST_PROXY", "1");
    expect(address("203.0.113.9")).toBe("203.0.113.9");
    // An https address has a proxy in front, unless it is said not to.
    vi.stubEnv("TRUST_PROXY", "");
    vi.stubEnv("APP_URL", "https://status.example.test");
    expect(address("203.0.113.9")).toBe("203.0.113.9");
    vi.stubEnv("TRUST_PROXY", "0");
    expect(address("203.0.113.9")).toBeNull();
  });

  it("strips one trusted hop and no more", () => {
    vi.stubEnv("TRUST_PROXY", "1");
    expect(address("1.1.1.1, 203.0.113.9, 104.16.1.1")).toBe("203.0.113.9");
    expect(address("1.1.1.1, 203.0.113.9")).toBe("203.0.113.9");
    expect(address("104.16.1.1")).toBe("104.16.1.1");
    expect(address("nonsense")).toBeNull();
    expect(address("")).toBeNull();
  });
});
