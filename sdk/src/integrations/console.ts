import type { Client } from "../client.js";
import { type ConsoleMethod, originalConsole } from "../logger.js";
import type { SentryLevel } from "../types.js";
import {
  isErrorLike,
  normalize,
  safely,
  safeString,
  truncate,
} from "../utils.js";

const METHODS: ConsoleMethod[] = [
  "debug",
  "info",
  "warn",
  "error",
  "log",
  "assert",
];

const LEVELS: Record<ConsoleMethod, SentryLevel> = {
  debug: "debug",
  info: "info",
  warn: "warning",
  error: "error",
  log: "info",
  assert: "error",
};

const MAX_MESSAGE = 1024;

// Every part is cut before it is joined, so a huge argument is never copied whole.
function format(arg: unknown): string {
  if (typeof arg === "string") return truncate(arg, MAX_MESSAGE);
  if (isErrorLike(arg)) {
    return `${truncate(safeString(arg.name), 200)}: ${truncate(safeString(arg.message), MAX_MESSAGE)}`;
  }
  if (arg !== null && typeof arg === "object") {
    const normalized = normalize(arg, 2, 200, 20);
    if (typeof normalized === "string") return normalized;
    try {
      return truncate(JSON.stringify(normalized), MAX_MESSAGE);
    } catch {
      return "[Object]";
    }
  }
  return truncate(safeString(arg), MAX_MESSAGE);
}

function join(args: unknown[]): string {
  let out = "";
  for (let i = 0; i < args.length && out.length <= MAX_MESSAGE; i++) {
    out += (i > 0 ? " " : "") + format(args[i]);
  }
  return out;
}

/** Breadcrumbs for console calls; the original methods still run, unchanged. */
export function installConsole(client: Client): (() => void) | undefined {
  const target = (
    globalThis as unknown as { console?: Record<string, unknown> }
  ).console;
  if (!target) return undefined;
  const wrapped: Partial<Record<ConsoleMethod, unknown>> = {};
  let inside = false;

  for (const method of METHODS) {
    const original = target[method];
    if (typeof original !== "function") continue;
    const fn = original as (...args: unknown[]) => unknown;
    originalConsole[method] = fn as (...args: unknown[]) => void;
    // One breadcrumb per call: console.assert, for one, calls console.warn itself.
    const wrapper = function (this: unknown, ...args: unknown[]): unknown {
      if (inside) return fn.apply(this, args);
      inside = true;
      try {
        safely(() => record(client, method, args));
        return fn.apply(this, args);
      } finally {
        inside = false;
      }
    };
    wrapped[method] = wrapper;
    target[method] = wrapper;
  }

  return () => {
    for (const method of METHODS) {
      // Leave it if something else has wrapped the console since.
      if (wrapped[method] && target[method] === wrapped[method]) {
        target[method] = originalConsole[method];
      }
      delete originalConsole[method];
    }
  };
}

function record(client: Client, method: ConsoleMethod, args: unknown[]): void {
  let message: string;
  if (method === "assert") {
    if (args[0]) return;
    const rest = join(args.slice(1));
    message = `Assertion failed: ${rest || "console.assert"}`;
  } else {
    message = join(args);
  }
  client.addBreadcrumb(
    {
      category: "console",
      level: LEVELS[method],
      message: truncate(message, MAX_MESSAGE),
      data: { logger: "console" },
    },
    { input: args, level: method },
  );
}
