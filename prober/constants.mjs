// Plain values shared by the check module, the app and the prober. No
// imports, so the browser bundle can carry them without the Node parts of
// check.mjs coming along.

export const DEFAULT_TIMEOUT_MS = 10_000;
export const DEFAULT_CERTIFICATE_WARN_DAYS = 14;
export const DEFAULT_DOMAIN_WARN_DAYS = 30;
export const DNS_TYPES = ["A", "AAAA", "CNAME", "MX", "TXT", "NS"];
/** What an HTTP check calls itself, unless the monitor sets its own. */
export const USER_AGENT =
  "StatOSS/1.0 (+https://github.com/kroqdotdev/statoss-standalone)";
