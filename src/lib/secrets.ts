import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";

import { bootSecret } from "./boot-secrets";

/*
 * Secrets people give StatOSS (monitor request headers and bodies, alert
 * destination URLs and keys, webhook secrets, channel and webhook subscriber
 * URLs) are sealed with AES-256-GCM before they reach the database. The key
 * is SECRETS_KEY in the environment, or secrets.json next to the database
 * (src/lib/boot-secrets.ts), so the database file alone holds no usable copy. Imported by the schema, so it reads
 * process.env itself rather than through src/lib/env.
 */

export const SEALED_PREFIX = "sealed:v1:";

interface Key {
  id: string;
  bytes: Buffer;
}

function keyFrom(bytes: Buffer): Key {
  return {
    id: createHash("sha256").update(bytes).digest("hex").slice(0, 8),
    bytes,
  };
}

function parseKey(name: string, value: string): Key {
  const bytes = Buffer.from(value, "base64");
  if (bytes.length !== 32)
    throw new Error(`${name} must be 32 bytes, base64 encoded`);
  return keyFrom(bytes);
}

let cached: { current: Key; all: Key[] } | undefined;

/**
 * SECRETS_KEY seals; SECRETS_KEY_OLD (comma separated) only opens, for a
 * rotation.
 */
function keys(): { current: Key; all: Key[] } {
  if (cached) return cached;
  const current = parseKey("SECRETS_KEY", bootSecret("SECRETS_KEY"));
  const old = (process.env.SECRETS_KEY_OLD ?? "")
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean)
    .map((v) => parseKey("SECRETS_KEY_OLD", v));
  cached = { current, all: [current, ...old] };
  return cached;
}

/** Throws at boot when there is no usable key. */
export function assertSecretsKey(): void {
  keys();
}

/** For tests that change the environment. */
export function forgetSecretsKeys(): void {
  cached = undefined;
}

export function isSealed(value: string): boolean {
  return value.startsWith(SEALED_PREFIX);
}

/**
 * Seals a value. Always: a value that only looks sealed, such as a monitor
 * body someone typed, must come back as typed rather than fail to open.
 */
export function seal(value: string): string {
  const { current } = keys();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", current.bytes, iv);
  const data = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  const packed = Buffer.concat([iv, cipher.getAuthTag(), data]);
  return `${SEALED_PREFIX}${current.id}:${packed.toString("base64")}`;
}

/** Whether a sealed value was sealed with SECRETS_KEY rather than an older key. */
export function sealedWithCurrent(value: string): boolean {
  return value.startsWith(`${SEALED_PREFIX}${keys().current.id}:`);
}

/** Opens a sealed value; anything else is returned as it is. */
export function unseal(value: string): string {
  if (!isSealed(value)) return value;
  const rest = value.slice(SEALED_PREFIX.length);
  const colon = rest.indexOf(":");
  const id = rest.slice(0, colon);
  const key = keys().all.find((k) => k.id === id);
  if (!key) throw new Error(`A secret is sealed with an unknown key (${id})`);
  const packed = Buffer.from(rest.slice(colon + 1), "base64");
  const decipher = createDecipheriv(
    "aes-256-gcm",
    key.bytes,
    packed.subarray(0, 12),
  );
  decipher.setAuthTag(packed.subarray(12, 28));
  return Buffer.concat([
    decipher.update(packed.subarray(28)),
    decipher.final(),
  ]).toString("utf8");
}
