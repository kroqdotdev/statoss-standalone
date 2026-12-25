export type ConsoleMethod =
  "debug" | "info" | "warn" | "error" | "log" | "assert";

type ConsoleFn = (...args: unknown[]) => void;

/** The console methods as they were before the console integration wrapped them. */
export const originalConsole: Partial<Record<ConsoleMethod, ConsoleFn>> = {};

function call(method: ConsoleMethod, args: unknown[]): void {
  try {
    const c = (globalThis as unknown as { console?: Record<string, unknown> })
      .console;
    const fn =
      originalConsole[method] ?? (c?.[method] as ConsoleFn | undefined);
    if (typeof fn === "function") fn.apply(c, args);
  } catch {
    // nowhere left to report to
  }
}

export interface Logger {
  readonly enabled: boolean;
  log(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
}

/** Writes only when debug is on, and never through the wrapped console. */
export function makeLogger(enabled: boolean): Logger {
  const write = (method: ConsoleMethod) =>
    enabled
      ? (...args: unknown[]) => call(method, ["[StatOSS]", ...args])
      : () => undefined;
  return {
    enabled,
    log: write("log"),
    warn: write("warn"),
    error: write("error"),
  };
}

/**
 * Prints an error the way the runtime would have if the SDK had not taken
 * over its crash handling. Not a debug message, so it ignores `debug`.
 */
export function printError(...args: unknown[]): void {
  call("error", args);
}
