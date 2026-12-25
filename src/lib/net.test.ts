import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  assertPublicHost,
  assertPublicUrl,
  followServer,
  isMetadataAddress,
  isPrivateAddress,
  pinnedLookup,
  privateTargetsAllowed,
  resolvePublicHost,
  setPrivateDefault,
} from "../../prober/net.mjs";

describe("the private address guard", () => {
  beforeEach(() => {
    // Turned on, as a server with open sign-up would have it.
    process.env.ALLOW_PRIVATE_TARGETS = "0";
  });
  afterEach(() => {
    delete process.env.ALLOW_PRIVATE_TARGETS;
    delete process.env.ALLOW_METADATA_TARGETS;
  });

  it("knows the ranges a check must not reach", () => {
    for (const ip of [
      "127.0.0.1",
      "10.1.2.3",
      "172.16.0.1",
      "172.31.255.255",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "0.0.0.0",
      "224.0.0.1",
      "::1",
      "::",
      "fc00::1",
      "fd12::1",
      "fe80::1",
      "::ffff:127.0.0.1",
      "::FFFF:10.0.0.1",
      "::ffff:a00:1",
      // Behind NAT64 as well.
      "64:ff9b::10.0.0.1",
      "64:ff9b::a9fe:a9fe",
    ])
      expect(isPrivateAddress(ip), ip).toBe(true);
    for (const ip of [
      "8.8.8.8",
      "172.32.0.1",
      "104.16.1.1",
      "2606:4700::1",
      "::ffff:808:808",
      "64:ff9b::808:808",
    ])
      expect(isPrivateAddress(ip), ip).toBe(false);
  });

  it("refuses loopback and private literals, and localhost by name", async () => {
    await expect(assertPublicHost("127.0.0.1")).rejects.toThrow(
      "private address",
    );
    await expect(assertPublicHost("[::1]")).rejects.toThrow("private address");
    await expect(assertPublicHost("localhost")).rejects.toThrow();
    await expect(assertPublicHost("app.localhost")).rejects.toThrow();
    await expect(
      assertPublicUrl("http://169.254.169.254/latest"),
    ).rejects.toThrow();
    await expect(assertPublicHost("8.8.8.8")).resolves.toBeUndefined();
    await expect(assertPublicUrl("not a url")).resolves.toBeUndefined();
  });
});

describe("whether private addresses are allowed", () => {
  afterEach(() => {
    delete process.env.ALLOW_PRIVATE_TARGETS;
    setPrivateDefault(null);
    vi.unstubAllEnvs();
  });

  it("refuses them with nothing set", async () => {
    delete process.env.ALLOW_PRIVATE_TARGETS;
    setPrivateDefault(null);
    expect(privateTargetsAllowed()).toBe(false);
    await expect(assertPublicHost("10.1.2.3")).rejects.toThrow(
      "private address",
    );
  });

  it("follows ALLOW_PRIVATE_TARGETS over any default", async () => {
    setPrivateDefault(() => false);
    process.env.ALLOW_PRIVATE_TARGETS = "1";
    await expect(assertPublicHost("127.0.0.1")).resolves.toBeUndefined();
    await expect(assertPublicHost("localhost")).resolves.toBeUndefined();
    setPrivateDefault(() => true);
    process.env.ALLOW_PRIVATE_TARGETS = "0";
    await expect(assertPublicHost("192.168.1.1")).rejects.toThrow(
      "private address",
    );
  });

  it("asks the default at every check while it is unset", async () => {
    let allowed = true;
    setPrivateDefault(() => allowed);
    await expect(assertPublicHost("10.1.2.3")).resolves.toBeUndefined();
    allowed = false;
    await expect(assertPublicHost("10.1.2.3")).rejects.toThrow(
      "private address",
    );
    setPrivateDefault(() => {
      throw new Error("no settings");
    });
    expect(privateTargetsAllowed()).toBe(false);
  });

  it("in the app, allows them while sign-up is by invite and refuses them while it is open", async () => {
    await import("./net");
    vi.stubEnv("SIGNUP", "invite");
    expect(privateTargetsAllowed()).toBe(true);
    vi.stubEnv("SIGNUP", "open");
    expect(privateTargetsAllowed()).toBe(false);
    vi.stubEnv("ALLOW_PRIVATE_TARGETS", "1");
    expect(privateTargetsAllowed()).toBe(true);
    vi.stubEnv("ALLOW_PRIVATE_TARGETS", "0");
    vi.stubEnv("SIGNUP", "invite");
    expect(privateTargetsAllowed()).toBe(false);
  });

  it("on a prober, follows the server and refuses them until it has said", () => {
    const heard = followServer();
    expect(privateTargetsAllowed()).toBe(false);
    heard(undefined);
    expect(privateTargetsAllowed()).toBe(false);
    heard(true);
    expect(privateTargetsAllowed()).toBe(true);
    heard("yes");
    expect(privateTargetsAllowed()).toBe(true);
    heard(false);
    expect(privateTargetsAllowed()).toBe(false);
    // Its own variable wins.
    process.env.ALLOW_PRIVATE_TARGETS = "1";
    expect(privateTargetsAllowed()).toBe(true);
  });
});

describe("the metadata guard", () => {
  afterEach(() => {
    delete process.env.ALLOW_PRIVATE_TARGETS;
    delete process.env.ALLOW_METADATA_TARGETS;
  });

  it("knows the clouds' metadata addresses in every form", () => {
    for (const ip of [
      "169.254.169.254",
      "169.254.170.2",
      "100.100.100.200",
      "fd00:ec2::254",
      "::ffff:169.254.169.254",
      "::ffff:a9fe:a9fe",
      "64:ff9b::a9fe:a9fe",
    ])
      expect(isMetadataAddress(ip), ip).toBe(true);
    for (const ip of ["10.0.0.1", "127.0.0.1", "8.8.8.8", "100.100.100.1"])
      expect(isMetadataAddress(ip), ip).toBe(false);
  });

  it("refuses them while private addresses are allowed", async () => {
    process.env.ALLOW_PRIVATE_TARGETS = "1";
    await expect(assertPublicHost("169.254.169.254")).rejects.toThrow(
      "private address",
    );
    // A URL writes a mapped address in hex.
    await expect(
      assertPublicUrl("http://[::ffff:169.254.169.254]/latest"),
    ).rejects.toThrow("private address");
    await expect(resolvePublicHost("metadata.google.internal")).rejects.toThrow(
      "private address",
    );
    await expect(assertPublicHost("10.0.0.1")).resolves.toBeUndefined();
  });

  it("lets them through only with ALLOW_METADATA_TARGETS=1", async () => {
    process.env.ALLOW_PRIVATE_TARGETS = "1";
    process.env.ALLOW_METADATA_TARGETS = "1";
    await expect(assertPublicHost("169.254.169.254")).resolves.toBeUndefined();
    process.env.ALLOW_PRIVATE_TARGETS = "0";
    await expect(assertPublicHost("169.254.169.254")).rejects.toThrow(
      "private address",
    );
  });
});

describe("the pinned lookup", () => {
  const addresses = [
    { address: "2606:4700::1", family: 6 },
    { address: "104.16.1.1", family: 4 },
  ];

  function ask(options: { family?: number; all?: boolean }) {
    return new Promise<unknown[]>((resolve) =>
      pinnedLookup({ addresses })("example.com", options, (...args) =>
        resolve(args),
      ),
    );
  }

  it("answers with the guard's addresses in their order", async () => {
    expect(await ask({ all: true })).toEqual([null, addresses]);
    expect(await ask({})).toEqual([null, "2606:4700::1", 6]);
  });

  it("keeps to the family asked for", async () => {
    expect(await ask({ family: 4 })).toEqual([null, "104.16.1.1", 4]);
    const [err] = await new Promise<unknown[]>((resolve) =>
      pinnedLookup({ addresses: [addresses[1]] })(
        "example.com",
        { family: 6 },
        (...args) => resolve(args),
      ),
    );
    expect(err).toMatchObject({ code: "ENOTFOUND" });
  });

  it("passes on the resolver's failure", async () => {
    const error = Object.assign(new Error("nope"), { code: "EAI_AGAIN" });
    const [err] = await new Promise<unknown[]>((resolve) =>
      pinnedLookup({ error })("example.com", {}, (...args) => resolve(args)),
    );
    expect(err).toBe(error);
  });
});
