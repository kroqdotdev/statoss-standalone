export const MAX_STRING = 8192;

export function now(): number {
  return Date.now() / 1000;
}

export function uuid4(): string {
  const c = (globalThis as { crypto?: Crypto }).crypto;
  try {
    if (c && typeof c.randomUUID === "function") {
      return c.randomUUID().replace(/-/g, "");
    }
  } catch {
    // randomUUID needs a secure context in browsers
  }
  const bytes = new Uint8Array(16);
  try {
    if (c && typeof c.getRandomValues === "function") c.getRandomValues(bytes);
    else throw new Error("no crypto");
  } catch {
    for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  let out = "";
  for (const b of bytes) out += (b < 16 ? "0" : "") + b.toString(16);
  return out;
}

export function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

export function toStringTag(value: unknown): string {
  try {
    return Object.prototype.toString.call(value);
  } catch {
    return "";
  }
}

export function isErrorLike(value: unknown): value is Error {
  if (!isObject(value)) return false;
  switch (toStringTag(value)) {
    case "[object Error]":
    case "[object Exception]":
    case "[object DOMException]":
    case "[object DOMError]":
      return true;
  }
  return value instanceof Error;
}

export function safeString(value: unknown): string {
  try {
    return String(value);
  } catch {
    return "[unprintable]";
  }
}

export function truncate(value: string, max = MAX_STRING): string {
  return value.length > max ? `${value.slice(0, max)}...` : value;
}

/** Runs fn and swallows anything it throws: the SDK must not break the app. */
export function safely<T>(fn: () => T, fallback?: T): T | undefined {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

/** Lets Node exit while a timer is pending. */
export function unref(timer: unknown): void {
  const t = timer as { unref?: () => void } | undefined;
  if (t && typeof t.unref === "function") safely(() => t.unref!());
}

/**
 * Buffers, typed arrays, DataViews, ArrayBuffers, Maps and Sets as their type
 * and size, such as [Uint8Array(30000000)], without reading their contents.
 */
export function summarize(obj: object): string | undefined {
  const name = safely(
    () => (obj as { constructor?: { name?: unknown } }).constructor?.name,
  );
  const tag = toStringTag(obj);
  const label = (fallback: string) =>
    typeof name === "string" && name ? name : fallback;
  if (typeof ArrayBuffer === "function" && ArrayBuffer.isView(obj)) {
    const view = obj as { length?: unknown; byteLength: number };
    const size =
      typeof view.length === "number" ? view.length : view.byteLength;
    return `[${label("TypedArray")}(${size})]`;
  }
  if (tag === "[object ArrayBuffer]" || tag === "[object SharedArrayBuffer]") {
    return `[${label("ArrayBuffer")}(${(obj as ArrayBuffer).byteLength})]`;
  }
  if (tag === "[object Map]" || tag === "[object Set]") {
    const size = safely(() => (obj as { size: unknown }).size);
    return `[${label(tag.slice(8, -1))}(${typeof size === "number" ? size : "?"})]`;
  }
  return undefined;
}

/**
 * Makes any value safe to put in JSON: cycles, functions, bigints, errors and
 * deep or wide structures become short strings, and long strings are cut.
 * Arrays and objects are read only up to `breadth` entries, and binary data,
 * Maps and Sets are summarised, so a huge value costs no more than what is kept.
 */
export function normalize(
  input: unknown,
  depth = 5,
  maxString = MAX_STRING,
  breadth = 1000,
): unknown {
  const ancestors: object[] = [];
  function walk(value: unknown, remaining: number): unknown {
    if (value === null || value === undefined || typeof value === "boolean")
      return value;
    if (typeof value === "number")
      return Number.isFinite(value) ? value : `[${value}]`;
    if (typeof value === "string") return truncate(value, maxString);
    if (typeof value === "bigint") return `[BigInt: ${value.toString()}]`;
    if (typeof value === "symbol") return `[${safeString(value)}]`;
    if (typeof value === "function")
      return `[Function: ${(value as { name?: string }).name || "<anonymous>"}]`;
    const obj = value as Record<string, unknown>;
    if (ancestors.includes(obj)) return "[Circular ~]";
    if (isErrorLike(obj)) {
      return walk(
        { name: obj.name, message: obj.message, stack: obj.stack },
        remaining,
      );
    }
    if (typeof obj.nodeType === "number" && typeof obj.nodeName === "string") {
      return `[Node: ${obj.nodeName.toLowerCase()}]`;
    }
    // Before toJSON: Buffer.toJSON would copy every byte into an array.
    const summary = summarize(obj);
    if (summary) return summary;
    if (typeof obj.toJSON === "function") {
      const json = safely(() => (obj.toJSON as () => unknown)());
      if (json !== obj) return walk(json, remaining);
    }
    if (remaining <= 0) return Array.isArray(obj) ? "[Array]" : "[Object]";
    ancestors.push(obj);
    let out: unknown;
    // Nothing past `breadth` entries is ever read or copied.
    if (Array.isArray(obj)) {
      const list: unknown[] = [];
      const n = Math.min(obj.length, breadth);
      for (let i = 0; i < n; i++) list.push(walk(obj[i], remaining - 1));
      if (obj.length > breadth) list.push("[MaxProperties ~]");
      out = list;
    } else {
      const map: Record<string, unknown> = {};
      let count = 0;
      for (const key in obj) {
        if (!Object.prototype.hasOwnProperty.call(obj, key)) continue;
        if (count++ >= breadth) {
          map[key] = "[MaxProperties ~]";
          break;
        }
        map[key] = walk(
          safely(() => obj[key], "[Unreadable]"),
          remaining - 1,
        );
      }
      out = map;
    }
    ancestors.pop();
    return out;
  }
  try {
    return walk(input, depth);
  } catch {
    return "[Unserializable]";
  }
}

const SECRET_KEY =
  /pass|secret|token|auth|cookie|session|csrf|xsrf|key|sig|jwt|credential|code|otp/i;

/** Removes credentials, the fragment and secret-looking query values from a URL. */
export function scrubUrl(url: string): string {
  try {
    let out = url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^@/?#]*@/i, "$1");
    const hash = out.indexOf("#");
    if (hash >= 0) out = out.slice(0, hash);
    const q = out.indexOf("?");
    if (q < 0) return out;
    const query = out
      .slice(q + 1)
      .split("&")
      .map((pair) => {
        const eq = pair.indexOf("=");
        const key = eq >= 0 ? pair.slice(0, eq) : pair;
        return eq >= 0 && SECRET_KEY.test(key) ? `${key}=[Filtered]` : pair;
      })
      .join("&");
    return `${out.slice(0, q + 1)}${query}`;
  } catch {
    return "";
  }
}
