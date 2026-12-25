/**
 * The event as StatOSS keeps it: the `body` column of errors.events, as
 * JSON. Intake writes it and the dashboard reads it, importing these types
 * with `import type`, so this file holds types only and depends on nothing.
 *
 * Strings an SDK did not send are empty, not missing. Frames are oldest
 * first, as Sentry sends them, and exceptions keep Sentry's order: the last
 * one is the one thrown.
 */

export interface StoredEvent {
  /** This shape's version, raised when a field changes meaning. */
  v: 1;
  /** The SDK's event id, 32 lowercase hex digits. */
  eventId: string;
  /** The event's own time, clamped, as an ISO 8601 UTC string. */
  timestamp: string;
  /** When intake took it, as an ISO 8601 UTC string. */
  received: string;
  /** fatal, error, warning, info, debug, or the SDK's own word. */
  level: string;
  platform: string;
  environment: string;
  release: string;
  dist: string;
  serverName: string;
  transaction: string;
  logger: string;
  /** `error` when the event has an exception, `default` for a message. */
  type: StoredEventType;
  title: string;
  culprit: string;
  /** The formatted message, else the thrown exception's value. */
  message: string;
  exceptions: StoredException[];
  /** The stack a message was sent with, when it has no exception. */
  stacktrace: StoredFrame[];
  /** The last 100, oldest first. */
  breadcrumbs: StoredBreadcrumb[];
  contexts: Record<string, unknown>;
  request: StoredRequest | null;
  user: StoredUser | null;
  tags: Record<string, string>;
  extra: Record<string, unknown>;
  /** The SDK's fingerprint as sent; empty when it sent none. */
  fingerprint: string[];
  grouping: StoredGrouping;
  sdk: StoredSdk | null;
  modules: Record<string, string>;
  /** False when any exception was unhandled, null when no SDK said. */
  handled: boolean | null;
}

export type StoredEventType = "error" | "default";

export interface StoredException {
  type: string;
  value: string;
  module: string;
  mechanism: StoredMechanism | null;
  /** Oldest first: the last frame is where it was thrown. */
  frames: StoredFrame[];
}

export interface StoredMechanism {
  /** How the SDK caught it: generic, onunhandledrejection, excepthook... */
  type: string;
  handled: boolean | null;
  /** Made up by the SDK to carry a stack, not thrown by the app. */
  synthetic: boolean;
}

export interface StoredFrame {
  file: string;
  path: string;
  module: string;
  function: string;
  line: number | null;
  column: number | null;
  inApp: boolean;
  /** Source lines before, at and after `line`, when the SDK sent them. */
  preContext?: string[];
  contextLine?: string;
  postContext?: string[];
  /** Local variables, scrubbed, when the SDK sent them. */
  vars?: Record<string, unknown>;
  /**
   * Where the frame was in the minified file, as the SDK sent it, when a
   * source map gave the place above.
   */
  minified?: {
    path: string;
    line: number | null;
    column: number | null;
    function: string;
    /**
     * The map renames names but gave this frame none: its function is the
     * build's own, which changes with each build, so grouping leaves it out.
     */
    unnamed?: boolean;
  };
}

export interface StoredBreadcrumb {
  /** ISO 8601 UTC, or empty when the SDK sent no time. */
  timestamp: string;
  type: string;
  category: string;
  level: string;
  message: string;
  data?: Record<string, unknown>;
}

export interface StoredRequest {
  url: string;
  method: string;
  /** The query string, without the leading question mark. */
  query: string;
  headers: Record<string, string>;
  data?: unknown;
}

export interface StoredUser {
  id: string;
  email: string;
  username: string;
  /** Only when the SDK sent one, or asked for the sender's address. */
  ip: string;
  name: string;
}

export interface StoredSdk {
  name: string;
  version: string;
}

/** Why an event landed in its group, for the issue page. */
export interface StoredGrouping {
  rule: GroupingRule;
  /** What was hashed, one string per part. */
  parts: string[];
  /** group_hash as a decimal string: a UInt64 does not fit a JS number. */
  hash: string;
}

/**
 * The rules in the order they are tried: the SDK's fingerprint, the in-app
 * frames, all named frames, the exception's type and value, the message,
 * and the title when nothing else is there.
 */
export type GroupingRule =
  | "fingerprint"
  | "in_app_frames"
  | "frames"
  | "exception"
  | "message"
  | "title";
