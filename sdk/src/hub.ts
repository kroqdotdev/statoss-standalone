import type { Client } from "./client.js";
import { getBuiltin } from "./runtime.js";
import { Scope } from "./scope.js";
import type { CaptureContext, Level } from "./types.js";
import { uuid4 } from "./utils.js";

interface ScopeStorage {
  getStore(): Scope | undefined;
  run<T>(store: Scope, callback: () => T): T;
}

type StorageClass = new () => ScopeStorage;

export interface Carrier {
  client?: Client;
  root: Scope;
  /** Without AsyncLocalStorage: the scopes of withScope callbacks still running synchronously. */
  stack: Scope[];
  /** Undefined until first needed, null when the runtime has none. */
  storage?: ScopeStorage | null;
  warnedNoStorage?: boolean;
  lastEventId?: string;
}

// On globalThis so the ESM and CJS builds, if both get loaded, share one SDK.
const KEY = "__statossSdk";
let fallback: Carrier | undefined;

export function getCarrier(): Carrier {
  const g = globalThis as unknown as Record<string, Carrier | undefined>;
  const existing = g[KEY] ?? fallback;
  if (existing) return existing;
  const carrier: Carrier = { root: new Scope(), stack: [] };
  try {
    Object.defineProperty(g, KEY, {
      value: carrier,
      configurable: true,
      enumerable: false,
      writable: true,
    });
  } catch {
    fallback = carrier;
  }
  return carrier;
}

export function getClient(): Client | undefined {
  return getCarrier().client;
}

function getStorage(carrier: Carrier): ScopeStorage | null {
  if (carrier.storage !== undefined) return carrier.storage;
  let storage: ScopeStorage | null = null;
  try {
    // Vercel Edge and Next.js edge expose it as a global; Node, Bun and Deno through node:async_hooks.
    const global = (globalThis as { AsyncLocalStorage?: StorageClass })
      .AsyncLocalStorage;
    const Ctor =
      typeof global === "function"
        ? global
        : getBuiltin<{ AsyncLocalStorage?: StorageClass }>("node:async_hooks")
            ?.AsyncLocalStorage;
    if (typeof Ctor === "function") storage = new Ctor();
  } catch {
    storage = null;
  }
  carrier.storage = storage;
  return storage;
}

export function getCurrentScope(): Scope {
  const carrier = getCarrier();
  const fromStorage = carrier.storage ? carrier.storage.getStore() : undefined;
  if (fromStorage) return fromStorage;
  return carrier.stack.length > 0
    ? carrier.stack[carrier.stack.length - 1]
    : carrier.root;
}

/**
 * Runs callback with a copy of the current scope, so what it sets applies only
 * to events captured inside it.
 *
 * With AsyncLocalStorage (Node 20.16+ and 22.3+, Bun, Deno, Vercel Edge,
 * Workers with nodejs_compat) the copy follows the callback's async work.
 * Without it (browsers, Workers without nodejs_compat) the copy is current
 * only until the callback first awaits: it is never left current for other
 * work to pick up, which would send one request's user with another's error.
 * After an await, capture through the scope argument (scope.captureException).
 */
export function withScope<T>(callback: (scope: Scope) => T): T {
  const carrier = getCarrier();
  const scope = getCurrentScope().clone();
  const storage = getStorage(carrier);
  if (storage) return storage.run(scope, () => callback(scope));

  const logger = carrier.client?.logger;
  if (logger?.enabled && !carrier.warnedNoStorage) {
    carrier.warnedNoStorage = true;
    logger.warn(
      "withScope cannot isolate across awaits here (no AsyncLocalStorage): its scope is current only until the callback first awaits. After that, capture with the scope it passes, such as scope.captureException(error).",
    );
  }
  carrier.stack.push(scope);
  try {
    return callback(scope);
  } finally {
    const i = carrier.stack.lastIndexOf(scope);
    if (i >= 0) carrier.stack.splice(i, 1);
  }
}

/** Runs a capture against the client with the given scope, or the current one. */
export function captureWith(
  scope: Scope | undefined,
  run: (client: Client, scope: Scope) => string,
): string {
  try {
    const carrier = getCarrier();
    if (carrier.client) {
      const id = run(carrier.client, scope ?? getCurrentScope());
      carrier.lastEventId = id;
      return id;
    }
  } catch {
    // never throw into the app
  }
  return uuid4();
}

/** captureMessage's second argument: a level or a context. */
export function messageContext(
  levelOrContext: Level | CaptureContext | undefined,
): CaptureContext | undefined {
  return typeof levelOrContext === "string"
    ? { level: levelOrContext }
    : levelOrContext;
}
