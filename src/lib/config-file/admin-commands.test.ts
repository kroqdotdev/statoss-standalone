import { verifyPassword } from "better-auth/crypto";
import { afterEach, beforeEach, expect, it } from "vitest";
import { openDb } from "@/db";
import { invitation, user } from "@/db/schema";
import { runAdmin } from "./admin-commands";
import { namedAdmins } from "./admins";

const NOW = Date.parse("2026-12-20T12:00:00Z");
let open: ReturnType<typeof openDb>;

beforeEach(() => {
  open = openDb(":memory:");
});
afterEach(() => open.sqlite.close());

const run = (args: string[], more: object = {}) =>
  runAdmin(open.db, { args, twoFactorOff: false, ...more }, NOW);
const hash = () =>
  open.sqlite.prepare("SELECT password FROM account").pluck().get() as string;

it("makes the first account and sets a new password", async () => {
  const made = await run(["create", "Me@Example.com"]);
  const password = /password is (\S+)$/.exec(made)?.[1] ?? "";
  expect(await verifyPassword({ hash: hash(), password })).toBe(true);
  expect(await run(["list"])).toBe("me@example.com  me  (admin)");
  await expect(run(["create", "me@example.com"])).rejects.toThrow("already");

  open.db.update(user).set({ twoFactorEnabled: true }).run();
  open.sqlite
    .prepare(
      "INSERT INTO session (id, expires_at, token, user_id) SELECT 's', 9e12, 't', id FROM user",
    )
    .run();
  const reset = ["reset-password", "me@example.com"];
  const said = await run(reset, { password: "chosen by hand" });
  expect(said).not.toContain("chosen by hand");
  expect(said).toContain("--two-factor-off");
  expect(
    await verifyPassword({ hash: hash(), password: "chosen by hand" }),
  ).toBe(true);
  expect(
    open.sqlite.prepare("SELECT COUNT(*) FROM session").pluck().get(),
  ).toBe(0);
  await run(reset, { twoFactorOff: true });
  expect(open.db.select().from(user).get()?.twoFactorEnabled).toBe(false);
  await expect(run(reset, { password: "short" })).rejects.toThrow("10");
});

it("makes an admin, who stays one under a new address", async () => {
  await run(["create", "me@example.com"]);
  await run(["create", "you@example.com"]);
  expect(namedAdmins(open.db)).toEqual([]);
  await run(["make-admin", "you@example.com"]);
  expect(namedAdmins(open.db)).toEqual(["you@example.com"]);
  await run(["change-email", "you@example.com", "new@example.com"]);
  expect(namedAdmins(open.db)).toEqual(["new@example.com"]);
  await expect(run(["make-admin", "who@example.com"])).rejects.toThrow(
    "nobody has an account",
  );
});

it("prints an invitation's link", async () => {
  await expect(run(["invite", "a@example.com"])).rejects.toThrow("no team");
  await run(["create", "me@example.com"]);
  const said = await run(["invite", "a@example.com", "admin"]);
  const row = open.db.select().from(invitation).get()!;
  expect(said).toContain(`/invite/${row.id}`);
  expect(row).toMatchObject({ email: "a@example.com", role: "admin" });
  expect(row.expiresAt.getTime()).toBeGreaterThan(NOW);
  await expect(run(["invite", "a@example.com", "owner"])).rejects.toThrow(
    "admin or member",
  );
});
