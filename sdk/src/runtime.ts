import { safely } from "./utils.js";

export type RuntimeName =
  | "browser"
  | "worker"
  | "node"
  | "bun"
  | "deno"
  | "cloudflare"
  | "vercel-edge"
  | "unknown";

export interface RuntimeInfo {
  name: RuntimeName;
  platform: "javascript" | "node";
  /** Browsers and web workers: key in the query, keepalive, page context. */
  browserLike: boolean;
  serverName?: string;
  contexts: Record<string, Record<string, unknown>>;
}

/** The parts of Node's process the SDK reads, all optional. */
export interface ProcessLike {
  version?: string;
  versions?: Record<string, string | undefined>;
  platform?: string;
  arch?: string;
  getBuiltinModule?: (id: string) => unknown;
  on?: (event: string, listener: (...args: never[]) => void) => unknown;
  off?: (event: string, listener: (...args: never[]) => void) => unknown;
  removeListener?: (
    event: string,
    listener: (...args: never[]) => void,
  ) => unknown;
  listeners?: (event: string) => ((...args: never[]) => void)[];
  emit?: (event: string, ...args: unknown[]) => boolean;
  exit?: (code?: number) => never;
  exitCode?: number | string;
  execArgv?: string[];
  env?: Record<string, string | undefined>;
}

interface OsLike {
  hostname?: () => string;
  release?: () => string;
  totalmem?: () => number;
  availableParallelism?: () => number;
  cpus?: () => unknown[];
}

interface DenoLike {
  version?: { deno?: string };
  build?: { os?: string; arch?: string };
  hostname?: () => string;
  permissions?: {
    querySync?: (d: { name: string; kind?: string }) => { state: string };
  };
}

function g(): Record<string, unknown> {
  return globalThis as unknown as Record<string, unknown>;
}

export function getProcess(): ProcessLike | undefined {
  const p = safely(() => g().process);
  return p && typeof p === "object" ? (p as ProcessLike) : undefined;
}

/** A Node built-in without a static import, so bundlers for the browser never see one. */
export function getBuiltin<T>(id: string): T | undefined {
  return safely(() => {
    const p = getProcess();
    return p && typeof p.getBuiltinModule === "function"
      ? (p.getBuiltinModule(id) as T | undefined)
      : undefined;
  });
}

export function detectRuntime(): RuntimeName {
  return (
    safely((): RuntimeName => {
      const global = g();
      const deno = global.Deno as DenoLike | undefined;
      if (
        deno &&
        typeof deno === "object" &&
        typeof deno.version?.deno === "string"
      )
        return "deno";
      const proc = getProcess();
      if ((global.Bun && typeof global.Bun === "object") || proc?.versions?.bun)
        return "bun";
      const nav = global.navigator as { userAgent?: unknown } | undefined;
      if (nav && nav.userAgent === "Cloudflare-Workers") return "cloudflare";
      if (typeof global.EdgeRuntime === "string") return "vercel-edge";
      if (
        global.window &&
        typeof global.window === "object" &&
        global.document &&
        typeof global.document === "object"
      ) {
        return "browser";
      }
      if (
        typeof global.WorkerGlobalScope === "function" &&
        typeof global.importScripts === "function"
      ) {
        return "worker";
      }
      if (proc?.versions?.node) return "node";
      return "unknown";
    }) ?? "unknown"
  );
}

const OS_NAMES: Record<string, string> = {
  darwin: "macOS",
  win32: "Windows",
  windows: "Windows",
  linux: "Linux",
  freebsd: "FreeBSD",
  openbsd: "OpenBSD",
  android: "Android",
};

function compact(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj))
    if (v !== undefined && v !== "") out[k] = v;
  return out;
}

/** Browser and OS from a user agent, for the common browsers only. */
export function parseUserAgent(ua: string): {
  browser?: { name: string; version: string };
  os?: { name: string; version?: string };
} {
  const out: ReturnType<typeof parseUserAgent> = {};
  const browsers: [RegExp, string][] = [
    [/Edg(?:e|A|iOS)?\/([\d.]+)/, "Edge"],
    [/OPR\/([\d.]+)/, "Opera"],
    [/SamsungBrowser\/([\d.]+)/, "Samsung Internet"],
    [/(?:Firefox|FxiOS)\/([\d.]+)/, "Firefox"],
    [/(?:Chrome|CriOS|HeadlessChrome)\/([\d.]+)/, "Chrome"],
    [/Version\/([\d.]+).*Safari\//, "Safari"],
  ];
  for (const [re, name] of browsers) {
    const m = re.exec(ua);
    if (m) {
      out.browser = { name, version: m[1] };
      break;
    }
  }
  let m: RegExpExecArray | null;
  if ((m = /Windows NT ([\d.]+)/.exec(ua)))
    out.os = { name: "Windows", version: m[1] };
  else if ((m = /(?:iPhone|iPad|iPod).*? OS ([\d_]+)/.exec(ua)))
    out.os = { name: "iOS", version: m[1].replace(/_/g, ".") };
  else if ((m = /Mac OS X ([\d_.]+)/.exec(ua)))
    out.os = { name: "macOS", version: m[1].replace(/_/g, ".") };
  else if ((m = /Android ([\d.]+)/.exec(ua)))
    out.os = { name: "Android", version: m[1] };
  else if (/CrOS/.test(ua)) out.os = { name: "Chrome OS" };
  else if (/Linux/.test(ua)) out.os = { name: "Linux" };
  return out;
}

function nodeLike(
  name: "node" | "bun",
): Pick<RuntimeInfo, "contexts" | "serverName"> {
  const proc = getProcess();
  const os = getBuiltin<OsLike>("node:os");
  const bun = g().Bun as { version?: string } | undefined;
  const runtime = compact({
    name,
    version:
      name === "bun" ? (bun?.version ?? proc?.versions?.bun) : proc?.version,
  });
  const osContext = compact({
    name: OS_NAMES[proc?.platform ?? ""] ?? proc?.platform,
    kernel_version: safely(() => os?.release?.()),
  });
  const device = compact({
    arch: proc?.arch,
    memory_size: safely(() => os?.totalmem?.()),
    processor_count: safely(
      () => os?.availableParallelism?.() ?? os?.cpus?.().length,
    ),
  });
  return {
    contexts: { runtime, os: osContext, device },
    serverName: safely(() => os?.hostname?.()),
  };
}

function deno(): Pick<RuntimeInfo, "contexts" | "serverName"> {
  const d = g().Deno as DenoLike;
  // Only when already allowed: asking for sys access would prompt the user.
  const serverName = safely(() =>
    d.permissions?.querySync?.({ name: "sys", kind: "hostname" }).state ===
    "granted"
      ? d.hostname?.()
      : undefined,
  );
  return {
    contexts: {
      runtime: compact({ name: "deno", version: d.version?.deno }),
      os: compact({ name: OS_NAMES[d.build?.os ?? ""] ?? d.build?.os }),
      device: compact({ arch: d.build?.arch }),
    },
    serverName,
  };
}

function browser(name: RuntimeName): Pick<RuntimeInfo, "contexts"> {
  const global = g();
  const ua =
    safely(
      () => (global.navigator as { userAgent?: string } | undefined)?.userAgent,
    ) ?? "";
  const parsed = typeof ua === "string" ? parseUserAgent(ua) : {};
  const contexts: Record<string, Record<string, unknown>> = {};
  if (parsed.browser) contexts.browser = parsed.browser;
  if (parsed.os) contexts.os = compact(parsed.os);
  if (name === "browser") {
    const screen = global.screen as
      { width?: number; height?: number } | undefined;
    const device = compact({
      screen_width_pixels: screen?.width,
      screen_height_pixels: screen?.height,
      screen_density: global.devicePixelRatio,
    });
    if (Object.keys(device).length) contexts.device = device;
  }
  return { contexts };
}

export function describeRuntime(
  name: RuntimeName = detectRuntime(),
): RuntimeInfo {
  const base = {
    name,
    platform: name === "node" ? ("node" as const) : ("javascript" as const),
    browserLike: name === "browser" || name === "worker",
  };
  const details = safely((): Pick<RuntimeInfo, "contexts" | "serverName"> => {
    switch (name) {
      case "node":
      case "bun":
        return nodeLike(name);
      case "deno":
        return deno();
      case "browser":
      case "worker":
        return browser(name);
      case "cloudflare":
      case "vercel-edge":
        return { contexts: { runtime: { name } } };
      default:
        return { contexts: {} };
    }
  }) ?? { contexts: {} };
  return { ...base, ...details };
}
