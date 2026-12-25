/**
 * Scrubbing, as Sentry's default server-side scrubbing does it, before
 * anything is stored: values under keys that look like passwords, secrets,
 * tokens, auth, cookies, sessions, CSRF, API keys or card numbers become
 * [Filtered], as do the Authorization and Cookie headers and query values
 * under such keys; card numbers are taken out of every string.
 */

export const FILTERED = "[Filtered]";

const SENSITIVE_KEY = new RegExp(
  [
    "passw(?:or)?d",
    "pwd",
    "secret",
    "token",
    "auth",
    "cookie",
    "session",
    "csrf",
    "xsrf",
    "api[-_.]?key",
    "private[-_.]?key",
    "credential",
    "bearer",
    "card[-_.]?(?:number|num)",
    "card[-_.]?no(?![a-z])",
    "credit[-_.]?card",
    "(?<![a-z])cc[-_.]?(?:number|num)",
  ].join("|"),
  "i",
);

export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY.test(key);
}

/** An absolute URL, or a path, with a query: `/api/x?token=...` too. */
const URL_WITH_QUERY = /^(?:[a-z][a-z0-9+.-]{0,30}:\/\/|\/)[^\s?#]*\?/i;

/**
 * A copy of `value` with the values under sensitive keys filtered, at any
 * depth, and the query values in URLs too. `value` is already depth-limited
 * JSON, so the recursion is bounded.
 */
export function scrubKeys(value: unknown): unknown {
  if (typeof value === "string")
    return URL_WITH_QUERY.test(value) ? scrubUrl(value) : value;
  if (Array.isArray(value)) return value.map(scrubKeys);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value))
      out[k] = isSensitiveKey(k) ? FILTERED : scrubKeys(v);
    return out;
  }
  return value;
}

/** `a=1&token=abc` reads `a=1&token=[Filtered]`. */
export function scrubQuery(query: string): string {
  if (!query) return query;
  return query
    .split("&")
    .map((pair) => {
      const eq = pair.indexOf("=");
      if (eq === -1) return pair;
      let name = pair.slice(0, eq);
      try {
        name = decodeURIComponent(name.replace(/\+/g, " "));
      } catch {
        // A malformed escape: judge the name as written.
      }
      return isSensitiveKey(name) ? `${pair.slice(0, eq)}=${FILTERED}` : pair;
    })
    .join("&");
}

/** A URL with the values of its sensitive query parameters filtered. */
export function scrubUrl(url: string): string {
  const q = url.indexOf("?");
  if (q === -1) return url;
  const hash = url.indexOf("#", q);
  const query = hash === -1 ? url.slice(q + 1) : url.slice(q + 1, hash);
  const rest = hash === -1 ? "" : url.slice(hash);
  return `${url.slice(0, q + 1)}${scrubQuery(query)}${rest}`;
}

/** Authorization and Cookie always, and any header with a sensitive name. */
export function scrubHeaders(
  headers: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    out[name] =
      lower === "authorization" || lower === "cookie" || isSensitiveKey(name)
        ? FILTERED
        : URL_WITH_QUERY.test(value)
          ? scrubUrl(value)
          : value;
  }
  return out;
}

/**
 * 13 to 19 digits, maybe in groups split by spaces or dashes, starting as
 * the card networks do (2 to 6) and passing the Luhn check. The check
 * keeps most long numbers that are not cards, like ids and timestamps.
 */
const CARD = /(?<!\d)[2-6]\d(?:[ -]?\d){11,17}(?!\d)/g;

export function scrubCards(text: string): string {
  if (text.length < 13) return text;
  return text.replace(CARD, (match) =>
    luhn(match.replace(/\D/g, "")) ? FILTERED : match,
  );
}

export function luhn(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (d < 0 || d > 9) return false;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return digits.length > 0 && sum % 10 === 0;
}

/** Takes card numbers out of every string under `value`, in place. */
export function scrubCardsDeep(value: unknown): void {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const v = value[i];
      if (typeof v === "string") value[i] = scrubCards(v);
      else if (v && typeof v === "object") scrubCardsDeep(v);
    }
  } else if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    for (const k of Object.keys(obj)) {
      const v = obj[k];
      if (typeof v === "string") obj[k] = scrubCards(v);
      else if (v && typeof v === "object") scrubCardsDeep(v);
    }
  }
}
