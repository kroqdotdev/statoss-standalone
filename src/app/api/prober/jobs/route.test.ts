import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/db", () => ({ getDrizzle: () => ({}) }));
vi.mock("@/lib/prober", () => ({
  authorizeProber: () => true,
  takeJobs: async () => [],
  UNNAMED_PROBER: "prober",
}));
vi.mock("@/lib/prober-registry", () => ({
  ensureProbers: () => {},
  noteProber: () => {},
}));

const { GET } = await import("./route");

async function poll() {
  const res = await GET(
    new Request("https://statoss.test/api/prober/jobs?wait=0&name=iad"),
  );
  return res.json();
}

describe("a prober's poll", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("tells the prober whether it may check private addresses", async () => {
    vi.stubEnv("ALLOW_PRIVATE_TARGETS", "");
    vi.stubEnv("SIGNUP", "invite");
    expect(await poll()).toEqual({ jobs: [], privateTargets: true });
    vi.stubEnv("SIGNUP", "open");
    expect(await poll()).toEqual({ jobs: [], privateTargets: false });
    vi.stubEnv("ALLOW_PRIVATE_TARGETS", "1");
    expect((await poll()).privateTargets).toBe(true);
    vi.stubEnv("ALLOW_PRIVATE_TARGETS", "0");
    vi.stubEnv("SIGNUP", "invite");
    expect((await poll()).privateTargets).toBe(false);
  });
});
