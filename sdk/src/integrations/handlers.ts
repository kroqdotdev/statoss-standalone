import type { Client } from "../client.js";
import { printError } from "../logger.js";
import { getProcess, type ProcessLike } from "../runtime.js";
import { frameAt } from "../stack.js";
import {
  isErrorLike,
  isObject,
  safely,
  safeString,
  truncate,
} from "../utils.js";

const SHUTDOWN_TIMEOUT_MS = 2000;

type Listener = (...args: never[]) => void;

interface EventTargetLike {
  addEventListener?: (type: string, listener: Listener) => void;
  removeEventListener?: (type: string, listener: Listener) => void;
}

interface ErrorEventLike {
  error?: unknown;
  message?: unknown;
  filename?: unknown;
  lineno?: unknown;
  colno?: unknown;
  reason?: unknown;
  defaultPrevented?: boolean;
  preventDefault?: () => void;
}

/**
 * Uncaught errors and unhandled rejections, per runtime. Edge runtimes have
 * no global hook, so there the app captures in its handlers.
 */
export function installGlobalHandlers(
  client: Client,
): (() => void) | undefined {
  switch (client.runtime.name) {
    case "node":
    case "bun":
      return processHandlers(client);
    case "deno":
      return eventHandlers(client, true);
    case "browser":
    case "worker":
      return eventHandlers(client, false);
    default:
      return undefined;
  }
}

/** Node's --unhandled-rejections mode from NODE_OPTIONS and the command line (which wins); "throw" by default. */
export function rejectionMode(proc: ProcessLike): string {
  const flags = [
    ...String(safely(() => proc.env?.NODE_OPTIONS) ?? "").split(/\s+/),
    ...(safely(() => proc.execArgv) ?? []),
  ];
  let mode = "throw";
  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i];
    if (flag.startsWith("--unhandled-rejections=")) {
      mode = flag.slice("--unhandled-rejections=".length);
    } else if (flag === "--unhandled-rejections" && i + 1 < flags.length) {
      mode = flags[++i];
    }
  }
  return ["strict", "warn", "none", "warn-with-error-code"].includes(mode)
    ? mode
    : "throw";
}

/** The error Node raises for a rejection with a value that is not an Error. */
function rejectionError(reason: unknown): Error {
  const error = new Error(
    `This error originated either by throwing inside of an async function without a catch block, or by rejecting a promise which was not handled with .catch(). The promise rejected with the reason "${truncate(safeString(reason), 200)}".`,
  );
  error.name = "UnhandledPromiseRejection";
  (error as { code?: string }).code = "ERR_UNHANDLED_REJECTION";
  return error;
}

/**
 * Node and Bun. A listener on uncaughtException or unhandledRejection
 * switches off the runtime's own handling, so the SDK does what the runtime
 * would have done, after sending:
 * - uncaught exception: print it and exit with 1, unless the app has its own
 *   listener;
 * - unhandled rejection, by Node's --unhandled-rejections mode: "throw" (the
 *   default) raises it as an uncaught exception, so the app's listener gets
 *   it or the process exits with 1; "warn-with-error-code" prints it and sets
 *   the exit code to 1; "warn" and "none" keep running; "strict" is raised by
 *   Node itself. An app with its own unhandledRejection listener decides.
 */
function processHandlers(client: Client): (() => void) | undefined {
  const proc = getProcess();
  if (
    !proc ||
    typeof proc.on !== "function" ||
    typeof proc.listeners !== "function"
  ) {
    return undefined;
  }
  const mode = rejectionMode(proc);
  let shuttingDown = false;
  let reraised: unknown = undefined;
  const others = (event: string, own: Listener) =>
    (proc.listeners?.(event) ?? []).filter(
      (l) => l !== own && l.name !== "domainUncaughtExceptionClear",
    ).length;

  const shutdown = (error: unknown) => {
    if (shuttingDown) return;
    shuttingDown = true;
    // First: if nothing keeps the process alive while sending, it still ends with 1.
    safely(() => {
      proc.exitCode = 1;
    });
    printError(error);
    const exit = () => {
      safely(() => proc.exit?.(1));
    };
    client.flush(SHUTDOWN_TIMEOUT_MS).then(exit, exit);
  };

  const onUncaught = (error: unknown, origin?: unknown) => {
    // A rejection passed on by onRejection below was captured there.
    if (reraised === undefined || error !== reraised) {
      const fromRejection = origin === "unhandledRejection";
      client.captureUnhandled(
        error,
        {
          type: fromRejection ? "onunhandledrejection" : "onuncaughtexception",
          handled: false,
        },
        "fatal",
        { rejection: fromRejection },
      );
    }
    if (others("uncaughtException", onUncaught as Listener) > 0) return;
    shutdown(error);
  };

  const onRejection = (reason: unknown) => {
    // In strict mode Node has already raised it as an uncaught exception.
    if (mode === "strict") return;
    const ownListener =
      others("unhandledRejection", onRejection as Listener) > 0;
    const crashes =
      mode === "throw" &&
      !ownListener &&
      others("uncaughtException", onUncaught as Listener) === 0;
    client.captureUnhandled(
      reason,
      { type: "onunhandledrejection", handled: false },
      crashes ? "fatal" : "error",
      { rejection: true },
    );
    if (ownListener) return;
    if (mode === "throw") {
      const error = isErrorLike(reason) ? reason : rejectionError(reason);
      reraised = error;
      safely(() =>
        proc.emit?.("uncaughtException", error, "unhandledRejection"),
      );
      reraised = undefined;
    } else if (mode === "warn-with-error-code") {
      printError("Unhandled promise rejection:", reason);
      safely(() => {
        proc.exitCode = 1;
      });
    }
  };

  proc.on("uncaughtException", onUncaught);
  proc.on("unhandledRejection", onRejection);
  return () => {
    const off = proc.off ?? proc.removeListener;
    safely(() => off?.call(proc, "uncaughtException", onUncaught));
    safely(() => off?.call(proc, "unhandledRejection", onRejection));
  };
}

/**
 * Browsers, web workers and Deno: the error and unhandledrejection events.
 * Deno exits on them, so there the SDK prevents that, sends, and then throws
 * the error again for Deno to print and exit as it would have, as Sentry's
 * Deno SDK does. A listener of the app's that already called preventDefault
 * keeps the process running.
 */
function eventHandlers(
  client: Client,
  deno: boolean,
): (() => void) | undefined {
  const target = globalThis as unknown as EventTargetLike;
  if (typeof target.addEventListener !== "function") return undefined;
  let exiting = false;

  const crash = (event: ErrorEventLike, error: unknown) => {
    if (!deno || event.defaultPrevented) return;
    safely(() => event.preventDefault?.());
    exiting = true;
    const rethrow = () => {
      throw error;
    };
    void client.flush(SHUTDOWN_TIMEOUT_MS).then(rethrow, rethrow);
  };

  const onError = (event: ErrorEventLike) => {
    if (exiting || !isObject(event)) return;
    const error = event.error;
    const message =
      typeof event.message === "string" && event.message
        ? event.message
        : undefined;
    const filename =
      typeof event.filename === "string" ? event.filename : undefined;
    // Cross-origin scripts give only "Script error." with a null error.
    client.captureUnhandled(
      error !== undefined && error !== null
        ? error
        : (message ?? "Unknown error"),
      { type: "onerror", handled: false },
      deno ? "fatal" : "error",
      {
        frame:
          filename && !isErrorLike(error)
            ? frameAt(
                filename,
                typeof event.lineno === "number" ? event.lineno : undefined,
                typeof event.colno === "number" ? event.colno : undefined,
              )
            : undefined,
      },
    );
    crash(event, error);
  };

  const onRejection = (event: ErrorEventLike) => {
    if (exiting || !isObject(event)) return;
    const reason =
      "reason" in event
        ? event.reason
        : (event as { detail?: { reason?: unknown } }).detail?.reason;
    client.captureUnhandled(
      reason,
      { type: "onunhandledrejection", handled: false },
      deno ? "fatal" : "error",
      { rejection: true },
    );
    crash(event, reason);
  };

  target.addEventListener("error", onError);
  target.addEventListener("unhandledrejection", onRejection);
  return () => {
    safely(() => target.removeEventListener?.("error", onError));
    safely(() =>
      target.removeEventListener?.("unhandledrejection", onRejection),
    );
  };
}
