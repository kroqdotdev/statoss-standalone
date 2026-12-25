import type { Event } from "../types.js";

/**
 * What makes two events the same for dedupe, as Sentry's Dedupe compares
 * them: message, exception types and values, frames and fingerprint.
 * Undefined for events with neither message nor exception.
 */
export function eventSignature(event: Event): string | undefined {
  const exceptions = event.exception?.values?.map((e) => [
    e.type,
    e.value,
    (e.stacktrace?.frames ?? []).map((f) => [
      f.filename,
      f.function,
      f.lineno,
      f.colno,
    ]),
  ]);
  if (!exceptions && event.message === undefined) return undefined;
  try {
    return JSON.stringify([
      event.message ?? null,
      exceptions ?? null,
      event.fingerprint ?? null,
    ]);
  } catch {
    return undefined;
  }
}
