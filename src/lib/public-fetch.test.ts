import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { fetchPublic } from "./public-fetch";

let server: Server;
let port = 0;

beforeAll(async () => {
  server = createServer((_req, res) => res.end("ok"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(() => {
  server.close();
});

afterEach(() => vi.unstubAllEnvs());

describe("a request to an address someone typed in", () => {
  it("is refused when the name points inward, where anyone may sign up", async () => {
    vi.stubEnv("SIGNUP", "open");
    await expect(
      fetchPublic(`http://localhost:${port}/`, { method: "POST" }),
    ).rejects.toThrow(/private/i);
  });

  it("connects to the address it resolved, where people sign up by invite", async () => {
    vi.stubEnv("SIGNUP", "invite");
    const res = await fetchPublic(`http://localhost:${port}/`, {
      method: "POST",
      body: "{}",
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok");
  });
});
