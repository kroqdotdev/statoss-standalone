import type { Logger } from "./logger.js";
import type { SentryLevel } from "./types.js";
import { safeString } from "./utils.js";

export const SENTRY_LEVELS: readonly SentryLevel[] = [
  "fatal",
  "error",
  "warning",
  "info",
  "debug",
];

/**
 * Names of your own: lowercase letters, digits, dots, dashes and
 * underscores. A level is at most 32 characters, as the server keeps it; a
 * category at most 64.
 */
const LEVEL_RE = /^[a-z0-9._-]{1,32}$/;
const CATEGORY_RE = /^[a-z0-9._-]{1,64}$/;

export const LEVEL_RULE =
  "use 1 to 32 lowercase letters, digits, dots, dashes or underscores";
export const CATEGORY_RULE =
  "use 1 to 64 lowercase letters, digits, dots, dashes or underscores";

export const LEVEL_TAG = "statoss.level";
export const CATEGORY_TAG = "statoss.category";

export function isSentryLevel(value: unknown): value is SentryLevel {
  return (
    typeof value === "string" &&
    (SENTRY_LEVELS as readonly string[]).includes(value)
  );
}

export function isLevelName(value: unknown): value is string {
  return typeof value === "string" && LEVEL_RE.test(value);
}

export function isCategoryName(value: unknown): value is string {
  return typeof value === "string" && CATEGORY_RE.test(value);
}

/** Keeps the entries of init's `levels` that are usable, logging the rest in debug mode. */
export function readLevels(
  input: unknown,
  logger: Logger,
): Record<string, SentryLevel> {
  const out: Record<string, SentryLevel> = {};
  if (input === undefined || input === null) return out;
  if (typeof input !== "object") {
    logger.warn(
      'Ignored `levels`: it should be an object such as { "payment-failed": "error" }.',
    );
    return out;
  }
  for (const [name, level] of Object.entries(
    input as Record<string, unknown>,
  )) {
    if (isSentryLevel(name)) {
      logger.warn(
        `Ignored level "${name}" in \`levels\`: it is already a Sentry level.`,
      );
    } else if (!isLevelName(name)) {
      logger.warn(`Ignored level "${name}" in \`levels\`: ${LEVEL_RULE}.`);
    } else if (!isSentryLevel(level)) {
      logger.warn(
        `Ignored level "${name}" in \`levels\`: map it to fatal, error, warning, info or debug.`,
      );
    } else {
      out[name] = level;
    }
  }
  return out;
}

export interface LevelChoice {
  level: SentryLevel;
  /** The custom name, when the level was one. */
  custom?: string;
}

/**
 * Picks the first usable level from candidates in order of precedence. A
 * custom name is sent as its mapped Sentry level (error when unmapped).
 */
export function chooseLevel(
  candidates: unknown[],
  levels: Record<string, SentryLevel>,
  fallback: SentryLevel,
  logger: Logger,
): LevelChoice {
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === null) continue;
    if (isSentryLevel(candidate)) return { level: candidate };
    if (isLevelName(candidate)) {
      return { level: levels[candidate] ?? "error", custom: candidate };
    }
    logger.warn(
      `Ignored level "${safeString(candidate)}": use a Sentry level or 1 to 32 lowercase letters, digits, dots, dashes or underscores.`,
    );
  }
  return { level: fallback };
}

export function readCategory(
  value: unknown,
  logger: Logger,
): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (isCategoryName(value)) return value;
  logger.warn(`Ignored category "${safeString(value)}": ${CATEGORY_RULE}.`);
  return undefined;
}
