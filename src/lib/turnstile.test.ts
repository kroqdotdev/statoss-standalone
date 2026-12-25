import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { humanCheckFrame, verifyHumanCheck } from "./turnstile";

describe("the browser check", () => {
  beforeEach(() => {
    process.env.TURNSTILE_SITE_KEY = "site";
    process.env.TURNSTILE_SECRET_KEY = "secret";
  });
  afterEach(() => {
    delete process.env.TURNSTILE_SITE_KEY;
    delete process.env.TURNSTILE_SECRET_KEY;
  });

  it("asks Cloudflare with the secret and says what it answered", async () => {
    const f = vi.fn(
      async (_url: string | URL | Request, init?: RequestInit) => {
        const body = new URLSearchParams(String(init?.body));
        expect(body.get("secret")).toBe("secret");
        return Response.json({ success: body.get("response") === "good" });
      },
    ) as unknown as typeof fetch;
    expect(await verifyHumanCheck("good", null, f)).toBe("ok");
    expect(await verifyHumanCheck("bad", null, f)).toBe("failed");
    expect(await verifyHumanCheck(null, null, f)).toBe("failed");
    expect(f).toHaveBeenCalledTimes(2);
  });

  it("says unavailable when Cloudflare cannot be asked", async () => {
    const down = vi.fn(async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch;
    const erroring = vi.fn(
      async () => new Response("", { status: 502 }),
    ) as unknown as typeof fetch;
    expect(await verifyHumanCheck("x", null, down)).toBe("unavailable");
    expect(await verifyHumanCheck("x", null, erroring)).toBe("unavailable");
  });

  it("is off, and passes everything, without keys", async () => {
    delete process.env.TURNSTILE_SITE_KEY;
    expect(humanCheckFrame()).toBeNull();
    expect(await verifyHumanCheck(null)).toBe("ok");
  });
});
