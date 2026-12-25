import type { Log } from "./logs.js";

/** The five levels Sentry knows. */
export type SentryLevel = "fatal" | "error" | "warning" | "info" | "debug";

/**
 * A Sentry level, or a name of your own such as "payment-failed". Custom
 * names are sent as the Sentry level they map to in `levels`, with the name
 * in the `statoss.level` tag.
 */
export type Level = SentryLevel | (string & {});

export type Primitive = string | number | boolean | bigint | null | undefined;

export interface User {
  id?: string | number;
  email?: string;
  username?: string;
  ip_address?: string;
  [key: string]: unknown;
}

export interface Breadcrumb {
  type?: string;
  category?: string;
  message?: string;
  level?: SentryLevel;
  data?: Record<string, unknown>;
  /** Seconds since the epoch; set for you when left out. */
  timestamp?: number;
}

export type BreadcrumbHint = Record<string, unknown>;

export interface StackFrame {
  filename?: string;
  abs_path?: string;
  function?: string;
  lineno?: number;
  colno?: number;
  in_app?: boolean;
}

export interface Mechanism {
  type: string;
  handled: boolean;
  synthetic?: boolean;
  source?: string;
  exception_id?: number;
  parent_id?: number;
}

export interface Exception {
  type: string;
  value: string;
  mechanism?: Mechanism;
  stacktrace?: { frames: StackFrame[] };
}

export interface RequestInfo {
  url?: string;
  method?: string;
  headers?: Record<string, string>;
  query_string?: string;
  data?: unknown;
}

export interface SdkInfo {
  name: string;
  version: string;
  integrations?: string[];
  packages?: { name: string; version: string }[];
}

/** A file the event's frames ran in; type "sourcemap" names its debug id. */
export interface DebugImage {
  type: string;
  code_file?: string;
  debug_id?: string;
  [key: string]: unknown;
}

/** An event in Sentry's schema, as the SDK sends it. */
export interface Event {
  event_id?: string;
  /** Seconds since the epoch, with fractions. */
  timestamp?: number;
  platform?: string;
  level?: Level;
  logger?: string;
  transaction?: string;
  server_name?: string;
  environment?: string;
  release?: string;
  dist?: string;
  message?: string;
  exception?: { values: Exception[] };
  breadcrumbs?: { values: Breadcrumb[] };
  tags?: Record<string, string>;
  extra?: Record<string, unknown>;
  contexts?: Record<string, Record<string, unknown>>;
  user?: User;
  request?: RequestInfo;
  fingerprint?: string[];
  sdk?: SdkInfo;
  debug_meta?: { images?: DebugImage[] };
  [key: string]: unknown;
}

/** What `captureException`, `captureMessage` and `captureEvent` take as context. */
export interface CaptureContext {
  /** A Sentry level or one of your own names (see `levels` in init). */
  level?: Level;
  tags?: Record<string, Primitive>;
  extra?: Record<string, unknown>;
  contexts?: Record<string, Record<string, unknown>>;
  user?: User;
  fingerprint?: string[];
  /** Sent as the `statoss.category` tag. */
  category?: string;
}

export interface EventHint {
  event_id: string;
  originalException?: unknown;
}

export interface ScopeData {
  tags?: Record<string, Primitive>;
  extra?: Record<string, unknown>;
  contexts?: Record<string, Record<string, unknown>>;
  user?: User;
  level?: Level;
  fingerprint?: string[];
}

/** Each defaults to true; integrations that do not apply to a runtime are skipped. */
export interface IntegrationToggles {
  /** Uncaught errors and unhandled rejections. */
  globalHandlers?: boolean;
  /** Breadcrumbs for console calls. */
  console?: boolean;
  /** Breadcrumbs for fetch requests. */
  fetch?: boolean;
  /** Breadcrumbs for history changes, in browsers. */
  navigation?: boolean;
  /** Breadcrumbs for clicks, in browsers. */
  clicks?: boolean;
  /** Drops an event identical to the one before it. */
  dedupe?: boolean;
}

export interface TransportRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
  /** True in browsers for small envelopes, so they survive a page unload. */
  keepalive: boolean;
}

export interface TransportResponse {
  status: number;
  headers?:
    | { get(name: string): string | null }
    | Record<string, string | null | undefined>;
}

/** Sends one envelope. The default uses fetch; tests can pass their own. */
export type Transport = (
  request: TransportRequest,
) => Promise<TransportResponse>;

export interface InitOptions {
  /** https://<key>@ingest.example.com/<app number>. Without one the SDK stays off. */
  dsn?: string;
  /** Defaults to "production". */
  environment?: string;
  release?: string;
  dist?: string;
  /** Sent as server_name; defaults to the host name in Node and Bun. */
  serverName?: string;
  /** Share of events to send, 0 to 1. Defaults to 1. */
  sampleRate?: number;
  /** Change or drop (return null) an event before it is sent. May be async. */
  beforeSend?: (
    event: Event,
    hint: EventHint,
  ) => Event | null | PromiseLike<Event | null>;
  /** Change or drop (return null) a breadcrumb before it is kept. */
  beforeBreadcrumb?: (
    breadcrumb: Breadcrumb,
    hint?: BreadcrumbHint,
  ) => Breadcrumb | null;
  /** Defaults to 100, which is also the most kept. */
  maxBreadcrumbs?: number;
  /**
   * When true, browsers ask the server to record the sender's IP address,
   * and log lines carry the scope's user. Defaults to false.
   */
  sendDefaultPii?: boolean;
  /** Tags on every event. */
  tags?: Record<string, Primitive>;
  initialScope?: ScopeData;
  /** Defaults to true. */
  enabled?: boolean;
  /** Logs what the SDK does to the console. Defaults to false. */
  debug?: boolean;
  transport?: Transport;
  integrations?: IntegrationToggles;
  /** Your own level names and the Sentry level each is sent as, such as { "payment-failed": "error" }. */
  levels?: Record<string, SentryLevel>;
  /** Sends the lines of `logger`, as Sentry's enableLogs does. Defaults to false. */
  logs?: boolean;
  /** Change or drop (return null) a log line before it is sent. */
  beforeSendLog?: (log: Log) => Log | null;
}
