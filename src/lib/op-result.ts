/**
 * How the shared account operations (destinations, alert settings,
 * subscribers, the team, API keys) say no. The dashboard shows the words;
 * the API turns the kind into a status and a code (api-account.ts).
 */

export type RefusalKind =
  | "bad_request"
  | "not_found"
  | "conflict"
  | "limit_reached"
  | "rate_limited"
  | "forbidden";

export interface Refused {
  error: string;
  kind: RefusalKind;
}

export function refused(kind: RefusalKind, error: string): Refused {
  return { kind, error };
}

/** Whether a result is a refusal. */
export function isRefused<T extends object>(
  result: T | Refused,
): result is Refused {
  return "error" in result && "kind" in result;
}
