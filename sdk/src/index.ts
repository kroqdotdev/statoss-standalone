import { Client, type ClientOptions } from "./client.js";
import {
  captureWith,
  getCarrier,
  getCurrentScope,
  messageContext,
} from "./hub.js";
import { type AppLogger, makeAppLogger } from "./logs.js";
import type { CheckSchema, Handle, SchemaSpec } from "./schema.js";
import type {
  Breadcrumb,
  CaptureContext,
  Event,
  InitOptions,
  Level,
  Primitive,
  User,
} from "./types.js";
import { isObject, safely } from "./utils.js";

export { withScope } from "./hub.js";
export type {
  AppLogger,
  Log,
  LogAttributes,
  LogAttributeValue,
  LogLevel,
  LogLevelOf,
  LogMessage,
  SerializedLog,
} from "./logs.js";
export { defineSchema } from "./schema.js";
export type {
  CategoryOf,
  CategorySettings,
  CheckSchema,
  FieldOf,
  FieldSettings,
  FieldType,
  FieldValue,
  Handle,
  LevelOf,
  LevelSettings,
  Like,
  RuleMatch,
  RuleSubject,
  SchemaColor,
  SchemaContext,
  SchemaRule,
  SchemaSpec,
  Severity,
} from "./schema.js";
export type { Scope } from "./scope.js";
export { SDK_NAME, SDK_VERSION } from "./version.js";
export type {
  Breadcrumb,
  BreadcrumbHint,
  CaptureContext,
  DebugImage,
  Event,
  EventHint,
  Exception,
  InitOptions,
  IntegrationToggles,
  Level,
  Mechanism,
  Primitive,
  RequestInfo,
  ScopeData,
  SdkInfo,
  SentryLevel,
  StackFrame,
  Transport,
  TransportRequest,
  TransportResponse,
  User,
} from "./types.js";

/**
 * Starts the SDK. Call it once, as early as you can. Calling it again replaces
 * the earlier setup. Without a valid DSN, or with enabled: false, nothing is
 * sent and nothing is patched. With `logs: true`, `logger`'s lines are sent.
 *
 * With a `schema` from defineSchema, its levels are sent as the Sentry level
 * each ranks like, and the capture functions and logger it returns take
 * only the schema's levels, categories and fields.
 */
export function init<const S extends SchemaSpec & CheckSchema<S> = SchemaSpec>(
  options?: InitOptions & { schema?: S },
): Handle<S>;
export function init(options: ClientOptions = {}): Handle {
  try {
    const carrier = getCarrier();
    carrier.client?.teardown();
    carrier.client = undefined;
    const opts: ClientOptions = isObject(options) ? options : {};
    const client = new Client(opts);
    carrier.root._apply(opts.initialScope);
    if (opts.tags) carrier.root.setTags(opts.tags);
    carrier.client = client;
    client.setup();
  } catch (error) {
    if (isObject(options) && options.debug) {
      safely(() => console.error("[StatOSS] init failed:", error));
    }
  }
  return HANDLE;
}

/** Sends an error (or anything thrown). Returns the event id. */
export function captureException(
  error: unknown,
  context?: CaptureContext,
): string {
  return captureWith(undefined, (client, scope) =>
    client.captureException(error, context, scope),
  );
}

/**
 * Sends a message. The second argument is a level (Sentry's or your own) or
 * a context. Returns the event id.
 */
export function captureMessage(
  message: string,
  levelOrContext?: Level | CaptureContext,
): string {
  return captureWith(undefined, (client, scope) =>
    client.captureMessage(message, messageContext(levelOrContext), scope),
  );
}

/** Sends an event you built in Sentry's schema. Returns the event id. */
export function captureEvent(event: Event, context?: CaptureContext): string {
  return captureWith(undefined, (client, scope) =>
    client.captureEvent(event, context, scope),
  );
}

/**
 * Log lines, sent when init has `logs: true`: logger.info("Paid", { orderId: 7 }),
 * logger.warn(logger.fmt`Took ${ms} ms`), logger.log("payment-failed", "Card declined").
 * Lines go out in batches; flush() and close() send what waits.
 */
export const logger: AppLogger = makeAppLogger((level, message, attributes) =>
  safely(() =>
    getCarrier().client?.captureLog(
      level,
      message,
      attributes,
      getCurrentScope(),
    ),
  ),
);

// What init returns: the same functions, typed by the schema. The client
// reads a context's fields whichever function it came through.
const HANDLE: Handle = Object.freeze({
  captureException,
  captureMessage,
  captureEvent,
  logger,
});

/** Pass null to forget the user. */
export function setUser(user: User | null): void {
  safely(() => getCurrentScope().setUser(user));
}

export function setTag(key: string, value: Primitive): void {
  safely(() => getCurrentScope().setTag(key, value));
}

export function setTags(tags: Record<string, Primitive>): void {
  safely(() => getCurrentScope().setTags(tags));
}

/** Pass null to remove the context. */
export function setContext(
  name: string,
  context: Record<string, unknown> | null,
): void {
  safely(() => getCurrentScope().setContext(name, context));
}

export function setExtra(key: string, value: unknown): void {
  safely(() => getCurrentScope().setExtra(key, value));
}

/** Records a breadcrumb on the current scope, through beforeBreadcrumb. Ignored before init. */
export function addBreadcrumb(breadcrumb: Breadcrumb): void {
  safely(() => getCarrier().client?.addBreadcrumb(breadcrumb));
}

/**
 * Waits up to timeoutMs (default 2000) for captured events to be sent.
 * Resolves true once nothing is left to send, false on timeout or before init.
 */
export function flush(timeoutMs?: number): Promise<boolean> {
  const client = safely(() => getCarrier().client);
  if (!client) return Promise.resolve(false);
  return client.flush(timeoutMs).catch(() => false);
}

/** Flushes, then stops the SDK and removes its integrations. */
export function close(timeoutMs?: number): Promise<boolean> {
  const carrier = safely(() => getCarrier());
  const client = carrier?.client;
  if (!carrier || !client) return Promise.resolve(false);
  carrier.client = undefined;
  return client.close(timeoutMs).catch(() => false);
}

/** The id of the last event captured, sent or not. */
export function lastEventId(): string | undefined {
  return safely(() => getCarrier().lastEventId);
}
