import { addDebugImages } from "./debug-ids.js";
import {
  authHeader,
  type Dsn,
  envelopeEndpoint,
  envelopeUrlWithQueryAuth,
  parseDsn,
} from "./dsn.js";
import {
  clientReportEnvelope,
  type DiscardedEvent,
  eventEnvelope,
  logEnvelope,
} from "./envelope.js";
import { addInitialFrame, eventFromUnknown } from "./event.js";
import { getCurrentScope } from "./hub.js";
import { installClicks, installNavigation } from "./integrations/browser.js";
import { installConsole } from "./integrations/console.js";
import { eventSignature } from "./integrations/dedupe.js";
import { installFetch } from "./integrations/fetch.js";
import { installGlobalHandlers } from "./integrations/handlers.js";
import {
  CATEGORY_TAG,
  chooseLevel,
  isSentryLevel,
  LEVEL_TAG,
  readCategory,
  readLevels,
} from "./levels.js";
import { type Logger, makeLogger } from "./logger.js";
import {
  bodyOf,
  chooseLogLevel,
  cutBody,
  isLogLevel,
  isLogMessage,
  LOG_SEVERITY,
  type Log,
  type LogAttributes,
  logLevelOf,
  type OwnLogLevel,
  ownLevelsFromSentry,
  type SerializedLog,
  serializeAttribute,
} from "./logs.js";
import { describeRuntime, type RuntimeInfo } from "./runtime.js";
import { readSchema, schemaLogLevels } from "./schema.js";
import { MAX_BREADCRUMBS, type Scope } from "./scope.js";
import { fetchTransport, Sender } from "./transport.js";
import type {
  Breadcrumb,
  BreadcrumbHint,
  CaptureContext,
  Event,
  EventHint,
  InitOptions,
  IntegrationToggles,
  Mechanism,
  RequestInfo,
  SentryLevel,
  StackFrame,
} from "./types.js";
import {
  isObject,
  isThenable,
  normalize,
  now,
  safely,
  safeString,
  scrubUrl,
  truncate,
  unref,
  uuid4,
} from "./utils.js";
import { SDK_NAME, SDK_PACKAGE, SDK_VERSION } from "./version.js";

const REPORT_INTERVAL_MS = 30_000;
const DEFAULT_FLUSH_MS = 2000;
// Log lines go out 100 at a time, or 5 seconds after the first waits, as
// Sentry's logger sends them, and well under an envelope item's 1 MiB.
const LOG_BATCH = 100;
const LOG_WAIT_MS = 5000;
const LOG_BATCH_CHARS = 800_000;
// The server drops event items over 1 MiB.
const MAX_EVENT_CHARS = 1_000_000;
const MAX_TAG_VALUE = 200;

const KNOWN_KEYS = new Set([
  "event_id",
  "timestamp",
  "platform",
  "level",
  "logger",
  "transaction",
  "server_name",
  "environment",
  "release",
  "dist",
  "message",
  "exception",
  "breadcrumbs",
  "tags",
  "extra",
  "contexts",
  "user",
  "request",
  "fingerprint",
  "sdk",
]);

function cleanTags(tags: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(tags)) {
    if (value === undefined || value === null) continue;
    out[key] = truncate(
      typeof value === "string" ? value : safeString(value),
      MAX_TAG_VALUE,
    );
  }
  return out;
}

/**
 * A line as a log item holds it, made valid again after beforeSendLog: one
 * of the six levels, a severity inside its range, typed attributes.
 */
function serializeLog(log: Log, traceId: string): SerializedLog {
  const level = isLogLevel(log.level)
    ? log.level
    : (logLevelOf(safeString(log.level)) ?? "info");
  const n = log.severityNumber;
  const severity =
    typeof n === "number" &&
    Number.isInteger(n) &&
    n >= LOG_SEVERITY[level] &&
    n <= LOG_SEVERITY[level] + 3
      ? n
      : LOG_SEVERITY[level];
  const attributes: SerializedLog["attributes"] = {};
  if (isObject(log.attributes)) {
    for (const [key, value] of Object.entries(log.attributes)) {
      const typed = serializeAttribute(value);
      if (key !== "" && typed) attributes[key] = typed;
    }
  }
  const body = cutBody(bodyOf(log.message), attributes);
  return {
    timestamp:
      typeof log.timestamp === "number" && Number.isFinite(log.timestamp)
        ? log.timestamp
        : now(),
    level,
    body,
    trace_id: traceId,
    severity_number: severity,
    attributes,
  };
}

/** A capture's context as the client reads it: init's handle adds fields. */
type ClientContext = CaptureContext & { fields?: unknown };

/** init's options as the client reads them: init may pass a schema. */
export type ClientOptions = InitOptions & { schema?: unknown };

/** A capture's fields, as tags. Keys starting statoss. are not fields. */
function fieldTags(fields: unknown, logger: Logger): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (fields === undefined || fields === null) return out;
  if (!isObject(fields) || Array.isArray(fields)) {
    logger.warn(
      'Ignored `fields`: it should be an object such as { route: "/pay" }.',
    );
    return out;
  }
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === null) continue;
    if (key === "" || key.startsWith("statoss.")) {
      logger.warn(
        `Ignored field "${key}": fields are not empty and do not start statoss.`,
      );
    } else if (
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean"
    ) {
      out[key] = value;
    } else {
      logger.warn(
        `Ignored field "${key}": its value should be a string, number or boolean.`,
      );
    }
  }
  return out;
}

function cleanContexts(
  contexts: Record<string, unknown>,
): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  for (const [name, value] of Object.entries(contexts)) {
    if (isObject(value))
      out[name] = normalize(value, 5) as Record<string, unknown>;
  }
  return out;
}

function pageRequest(): RequestInfo | undefined {
  const g = globalThis as {
    location?: { href?: unknown };
    navigator?: { userAgent?: unknown };
  };
  const href = safely(() => g.location?.href);
  const ua = safely(() => g.navigator?.userAgent);
  const request: RequestInfo = {};
  if (typeof href === "string") request.url = scrubUrl(href);
  if (typeof ua === "string") request.headers = { "User-Agent": ua };
  return Object.keys(request).length ? request : undefined;
}

function crumbsOf(value: unknown): Breadcrumb[] {
  if (Array.isArray(value)) return value as Breadcrumb[];
  if (isObject(value) && Array.isArray(value.values))
    return value.values as Breadcrumb[];
  return [];
}

function withTimeout(promise: Promise<unknown>, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    unref(timer);
    promise.then(
      () => {
        clearTimeout(timer);
        resolve(true);
      },
      () => {
        clearTimeout(timer);
        resolve(true);
      },
    );
  });
}

interface CaptureHint {
  originalException?: unknown;
  /** Beats the scope's level; the context argument still wins. */
  level?: SentryLevel;
  eventId?: string;
}

export class Client {
  readonly logger: Logger;
  readonly runtime: RuntimeInfo;
  readonly enabled: boolean;
  readonly integrations: string[] = [];
  private readonly options: ClientOptions;
  private readonly dsn?: Dsn;
  private readonly endpoint?: string;
  private readonly sender?: Sender;
  private readonly levels: Record<string, SentryLevel>;
  private readonly logLevels: Record<string, OwnLogLevel>;
  private readonly logsOn: boolean;
  private readonly sampleRate: number;
  private readonly maxBreadcrumbs: number;
  private readonly discarded = new Map<string, DiscardedEvent>();
  private readonly pending = new Set<Promise<void>>();
  private readonly teardowns: (() => void)[] = [];
  private reportTimer?: ReturnType<typeof setTimeout>;
  private previousSignature?: string;
  private closed = false;
  private logBuffer: SerializedLog[] = [];
  private logChars = 0;
  private logTimer?: ReturnType<typeof setTimeout>;
  private saidLogsOff = false;
  /** The trace id of every log line: one per client, as Sentry's SDKs do without tracing. */
  private logTraceId: string | undefined;

  constructor(options: ClientOptions) {
    this.options = options;
    this.logger = makeLogger(options.debug === true);
    this.runtime = describeRuntime();
    // What `levels` says wins over the schema.
    const given = readLevels(options.levels, this.logger);
    this.levels = { ...readSchema(options.schema, this.logger), ...given };
    this.logLevels = {
      ...schemaLogLevels(options.schema),
      ...ownLevelsFromSentry(given),
    };
    this.logsOn = options.logs === true;

    const rate = options.sampleRate;
    if (
      rate !== undefined &&
      !(typeof rate === "number" && rate >= 0 && rate <= 1)
    ) {
      this.logger.warn(
        "Ignored sampleRate: it should be a number from 0 to 1.",
      );
    }
    this.sampleRate =
      typeof rate === "number" && rate >= 0 && rate <= 1 ? rate : 1;

    const max = options.maxBreadcrumbs;
    this.maxBreadcrumbs =
      typeof max === "number" && max >= 0
        ? Math.min(Math.floor(max), MAX_BREADCRUMBS)
        : MAX_BREADCRUMBS;

    let dsn: Dsn | undefined;
    if (options.enabled === false) {
      this.logger.log("Not started: enabled is false.");
    } else if (options.dsn === undefined || options.dsn === "") {
      this.logger.warn("Not started: no DSN given.");
    } else {
      const parsed = parseDsn(options.dsn);
      if (parsed.error !== undefined)
        this.logger.warn(`Not started: ${parsed.error}`);
      dsn = parsed.dsn;
    }
    this.dsn = dsn;
    this.enabled = dsn !== undefined;
    if (!dsn) return;

    this.endpoint = envelopeEndpoint(dsn);
    const browserLike = this.runtime.browserLike;
    this.sender = new Sender({
      url: browserLike ? envelopeUrlWithQueryAuth(dsn) : this.endpoint,
      headers: browserLike
        ? { "Content-Type": "text/plain;charset=UTF-8" }
        : {
            "Content-Type": "application/x-sentry-envelope",
            "X-Sentry-Auth": authHeader(dsn),
          },
      browserLike,
      transport: options.transport ?? fetchTransport(browserLike),
      recordLoss: (reason, category, quantity) =>
        this.recordLoss(reason, category, quantity),
      logger: this.logger,
    });
    this.logger.log(
      `Started for app ${dsn.projectId} on ${dsn.host} (${this.runtime.name}, ${SDK_NAME} ${SDK_VERSION}).`,
    );
  }

  /** Installs the integrations that apply to this runtime. */
  setup(): void {
    if (!this.enabled) return;
    const toggles: Required<IntegrationToggles> = {
      globalHandlers: true,
      console: true,
      fetch: true,
      navigation: true,
      clicks: true,
      dedupe: true,
      ...this.options.integrations,
    };
    const add = (
      name: string,
      on: boolean,
      install: () => (() => void) | undefined,
    ) => {
      if (!on) return;
      const teardown = safely(install);
      if (!teardown) return;
      this.integrations.push(name);
      this.teardowns.push(teardown);
    };
    const browser = this.runtime.name === "browser";
    add("GlobalHandlers", toggles.globalHandlers, () =>
      installGlobalHandlers(this),
    );
    add("Console", toggles.console, () => installConsole(this));
    add("Fetch", toggles.fetch, () => installFetch(this));
    add("Navigation", browser && toggles.navigation, () =>
      installNavigation(this),
    );
    add("Clicks", browser && toggles.clicks, () => installClicks(this));
    if (toggles.dedupe) this.integrations.push("Dedupe");
    if (browser) this.flushReportsWhenHidden();
    if (this.logsOn) this.sendLogsBeforeExit();
    this.logger.log(`Integrations: ${this.integrations.join(", ") || "none"}.`);
  }

  /**
   * Keeps a log line for the next envelope of lines. The level is one of
   * the six, a Sentry level, or the app's own (sent at its range's level
   * with statoss.level); attributes go along typed, as Sentry's logger
   * sends them.
   */
  captureLog(
    level: unknown,
    message: unknown,
    attributes: unknown,
    scope: Scope,
  ): void {
    if (!this.enabled || this.closed) return;
    if (!this.logsOn) {
      if (!this.saidLogsOff) {
        this.saidLogsOff = true;
        this.logger.log("Log lines are not sent: init has no logs: true.");
      }
      return;
    }
    try {
      const choice = chooseLogLevel(level, this.logLevels, this.logger);
      const attrs: LogAttributes = {};
      if (isObject(attributes) && !Array.isArray(attributes)) {
        for (const [key, value] of Object.entries(attributes))
          if (key !== "") attrs[key] = value;
      } else if (attributes !== undefined && attributes !== null) {
        this.logger.warn(
          "Ignored a log line's attributes: they should be an object such as { orderId: 7 }.",
        );
      }
      // What the line says wins over what the SDK adds.
      const add = (key: string, value: unknown) => {
        if (value !== undefined && value !== null && !(key in attrs))
          attrs[key] = value;
      };
      add("sentry.environment", this.options.environment ?? "production");
      add("sentry.release", this.options.release);
      add("sentry.sdk.name", SDK_NAME);
      add("sentry.sdk.version", SDK_VERSION);
      add("server.address", this.options.serverName ?? this.runtime.serverName);
      // The user goes on a line only with sendDefaultPii.
      const user = scope._user;
      if (user && this.options.sendDefaultPii) {
        add("user.id", user.id);
        add("user.email", user.email);
        add("user.name", user.username);
      }
      if (isLogMessage(message) && message.values.length > 0) {
        attrs["sentry.message.template"] = message.template;
        message.values.forEach((value, i) => {
          attrs[`sentry.message.parameter.${i}`] = value;
        });
      }
      if (choice.custom) attrs[LEVEL_TAG] = choice.custom;
      let log: Log | null = {
        level: choice.level,
        message: bodyOf(message),
        attributes: attrs,
        severityNumber: choice.severity,
        timestamp: now(),
      };
      if (this.options.beforeSendLog) {
        try {
          log = this.options.beforeSendLog(log);
        } catch (error) {
          this.logger.error(
            "beforeSendLog threw, so the line was dropped:",
            error,
          );
          this.recordLoss("internal_sdk_error", "log_item");
          return;
        }
        if (!isObject(log)) {
          this.recordLoss("before_send", "log_item");
          return;
        }
      }
      this.logTraceId ??= uuid4();
      this.keepLog(serializeLog(log, this.logTraceId));
    } catch (error) {
      this.logger.error("Could not capture a log line:", error);
    }
  }

  captureException(
    error: unknown,
    context: CaptureContext | undefined,
    scope: Scope,
  ): string {
    return this.capture(
      () => eventFromUnknown(error, { type: "generic", handled: true }),
      context,
      scope,
      { originalException: error },
    );
  }

  captureMessage(
    message: unknown,
    context: CaptureContext | undefined,
    scope: Scope,
  ): string {
    return this.capture(
      () => ({ message: truncate(safeString(message)), level: "info" }),
      context,
      scope,
      {},
    );
  }

  captureEvent(
    event: Event,
    context: CaptureContext | undefined,
    scope: Scope,
  ): string {
    const id =
      isObject(event) && typeof event.event_id === "string"
        ? event.event_id
        : "";
    return this.capture(() => ({ ...event }), context, scope, {
      eventId: /^[0-9a-f]{32}$/.test(id) ? id : undefined,
    });
  }

  /** @internal Used by the global handlers. */
  captureUnhandled(
    input: unknown,
    mechanism: Mechanism,
    level: SentryLevel,
    options: { rejection?: boolean; frame?: StackFrame } = {},
  ): string {
    return this.capture(
      () => {
        const event = eventFromUnknown(input, mechanism, options.rejection);
        return options.frame ? addInitialFrame(event, options.frame) : event;
      },
      undefined,
      getCurrentScope(),
      { originalException: input, level },
    );
  }

  /** Applies beforeBreadcrumb and keeps the breadcrumb on the current scope. */
  addBreadcrumb(breadcrumb: Breadcrumb, hint?: BreadcrumbHint): void {
    if (
      !this.enabled ||
      this.closed ||
      this.maxBreadcrumbs === 0 ||
      !isObject(breadcrumb)
    )
      return;
    try {
      let crumb: Breadcrumb | null = { timestamp: now(), ...breadcrumb };
      if (crumb.message !== undefined)
        crumb.message = truncate(safeString(crumb.message), 1024);
      if (crumb.data !== undefined) {
        crumb.data = normalize(crumb.data, 3, 1024) as Record<string, unknown>;
      }
      if (this.options.beforeBreadcrumb)
        crumb = this.options.beforeBreadcrumb(crumb, hint);
      if (!crumb) return;
      const scope = getCurrentScope();
      scope._maxBreadcrumbs = this.maxBreadcrumbs;
      scope.addBreadcrumb(crumb);
    } catch (error) {
      this.logger.error("Could not add a breadcrumb:", error);
    }
  }

  /** True for a URL this client sends envelopes to, so the fetch breadcrumbs skip it. */
  isOwnUrl(url: string): boolean {
    return this.endpoint !== undefined && url.startsWith(this.endpoint);
  }

  /** Counts something not sent, for the next client report. */
  recordLoss(reason: string, category: string, quantity = 1): void {
    const key = `${reason}:${category}`;
    const entry = this.discarded.get(key);
    if (entry) entry.quantity += quantity;
    else this.discarded.set(key, { reason, category, quantity });
    if (this.reportTimer === undefined && this.sender) {
      this.reportTimer = safely(() =>
        setTimeout(() => {
          this.reportTimer = undefined;
          this.sendClientReport();
        }, REPORT_INTERVAL_MS),
      );
      unref(this.reportTimer);
    }
  }

  sendClientReport(): void {
    if (this.reportTimer !== undefined) {
      clearTimeout(this.reportTimer);
      this.reportTimer = undefined;
    }
    if (!this.discarded.size || !this.sender || !this.dsn) return;
    const discarded = [...this.discarded.values()];
    this.discarded.clear();
    this.sender.send(clientReportEnvelope(discarded, this.dsn));
  }

  /** Waits for captured events to be sent; false if timeoutMs passed first. */
  async flush(timeoutMs = DEFAULT_FLUSH_MS): Promise<boolean> {
    if (!this.sender) return true;
    this.sendLogs();
    const deadline = Date.now() + timeoutMs;
    const left = () => Math.max(0, deadline - Date.now());
    const processed = this.pending.size
      ? await withTimeout(Promise.all([...this.pending]), timeoutMs)
      : true;
    this.sendClientReport();
    let sent = await this.sender.flush(left());
    // Report what this flush itself lost, such as events that hit a network error.
    if (this.discarded.size) {
      this.sendClientReport();
      sent = (await this.sender.flush(left())) && sent;
    }
    return processed && sent;
  }

  /** Flushes, then removes the integrations. Nothing is captured afterwards. */
  async close(timeoutMs = DEFAULT_FLUSH_MS): Promise<boolean> {
    this.closed = true;
    this.teardown();
    return this.flush(timeoutMs);
  }

  /** Removes the integrations at once, without waiting; log lines kept go out. */
  teardown(): void {
    for (const teardown of this.teardowns.splice(0)) safely(teardown);
    this.sendLogs();
  }

  private keepLog(log: SerializedLog): void {
    const size = safely(() => JSON.stringify(log).length, 0) ?? 0;
    if (this.logBuffer.length > 0 && this.logChars + size > LOG_BATCH_CHARS)
      this.sendLogs();
    this.logBuffer.push(log);
    this.logChars += size;
    if (this.logBuffer.length >= LOG_BATCH) {
      this.sendLogs();
    } else if (this.logTimer === undefined) {
      this.logTimer = safely(() =>
        setTimeout(() => {
          this.logTimer = undefined;
          this.sendLogs();
        }, LOG_WAIT_MS),
      );
      unref(this.logTimer);
    }
  }

  /** Sends the log lines kept, as one envelope. */
  private sendLogs(): void {
    if (this.logTimer !== undefined) {
      clearTimeout(this.logTimer);
      this.logTimer = undefined;
    }
    if (this.logBuffer.length === 0 || !this.sender || !this.dsn) return;
    const logs = this.logBuffer;
    this.logBuffer = [];
    this.logChars = 0;
    this.sender.send(logEnvelope(logs, this.dsn));
  }

  /**
   * In Node, Bun and Deno: sends the lines kept when the process runs out
   * of work, since the timer that would send them does not keep it alive.
   */
  private sendLogsBeforeExit(): void {
    const proc = (
      globalThis as {
        process?: {
          on?: (event: string, listener: () => void) => unknown;
          removeListener?: (event: string, listener: () => void) => unknown;
        };
      }
    ).process;
    if (!proc || typeof proc.on !== "function") return;
    const onBeforeExit = () => safely(() => this.sendLogs());
    safely(() => proc.on!("beforeExit", onBeforeExit));
    this.teardowns.push(() =>
      proc.removeListener?.("beforeExit", onBeforeExit),
    );
  }

  private flushReportsWhenHidden(): void {
    const doc = (
      globalThis as {
        document?: {
          visibilityState?: string;
          addEventListener?: (t: string, l: () => void) => void;
          removeEventListener?: (t: string, l: () => void) => void;
        };
      }
    ).document;
    if (!doc || typeof doc.addEventListener !== "function") return;
    const onChange = () => {
      if (doc.visibilityState !== "hidden") return;
      safely(() => this.sendLogs());
      safely(() => this.sendClientReport());
    };
    doc.addEventListener("visibilitychange", onChange);
    this.teardowns.push(() =>
      doc.removeEventListener?.("visibilitychange", onChange),
    );
  }

  private capture(
    build: () => Event,
    context: CaptureContext | undefined,
    scope: Scope,
    hint: CaptureHint,
  ): string {
    const eventId = hint.eventId ?? uuid4();
    if (!this.enabled || this.closed) return eventId;
    try {
      const event = this.prepare(build(), context, scope, eventId, hint.level);
      const task = this.process(event, {
        event_id: eventId,
        originalException: hint.originalException,
      }).catch((error: unknown) => {
        this.logger.error("Could not send an event:", error);
      });
      this.pending.add(task);
      void task.then(() => this.pending.delete(task));
    } catch (error) {
      this.logger.error("Could not capture an event:", error);
    }
    return eventId;
  }

  /** Merges scope, context and options into the event, in Sentry's field order. */
  private prepare(
    base: Event,
    context: CaptureContext | undefined,
    scope: Scope,
    eventId: string,
    forcedLevel?: SentryLevel,
  ): Event {
    const ctx: ClientContext = isObject(context) ? context : {};
    const choice = chooseLevel(
      [ctx.level, forcedLevel, scope._level, base.level],
      this.levels,
      "error",
      this.logger,
    );
    const tags: Record<string, unknown> = {
      ...scope._tags,
      ...ctx.tags,
      ...fieldTags(ctx.fields, this.logger),
      ...base.tags,
    };
    if (choice.custom) tags[LEVEL_TAG] = choice.custom;
    const category = readCategory(ctx.category, this.logger);
    if (category) tags[CATEGORY_TAG] = category;

    const user: Record<string, unknown> = {
      ...scope._user,
      ...ctx.user,
      ...base.user,
    };
    if (
      this.options.sendDefaultPii &&
      this.runtime.browserLike &&
      user.ip_address === undefined
    ) {
      user.ip_address = "{{auto}}";
    }
    const request = this.runtime.browserLike
      ? { ...pageRequest(), ...base.request }
      : base.request;
    const fingerprint =
      base.fingerprint ?? ctx.fingerprint ?? scope._fingerprint;
    const allCrumbs = [...scope._breadcrumbs, ...crumbsOf(base.breadcrumbs)];
    const breadcrumbs = allCrumbs.slice(
      Math.max(0, allCrumbs.length - this.maxBreadcrumbs),
    );

    const event: Event = {
      event_id: eventId,
      timestamp: typeof base.timestamp === "number" ? base.timestamp : now(),
      platform: base.platform ?? this.runtime.platform,
      level: choice.level,
    };
    const set = (key: string, value: unknown) => {
      if (value === undefined) return;
      if (
        isObject(value) &&
        !Array.isArray(value) &&
        Object.keys(value).length === 0
      )
        return;
      event[key] = value;
    };
    set("logger", base.logger);
    set("transaction", base.transaction);
    set(
      "server_name",
      base.server_name ?? this.options.serverName ?? this.runtime.serverName,
    );
    set(
      "environment",
      base.environment ?? this.options.environment ?? "production",
    );
    set("release", base.release ?? this.options.release);
    set("dist", base.dist ?? this.options.dist);
    set("message", base.message);
    set("exception", base.exception);
    set(
      "breadcrumbs",
      breadcrumbs.length ? { values: breadcrumbs } : undefined,
    );
    set("tags", cleanTags(tags));
    set(
      "extra",
      normalize({ ...scope._extra, ...ctx.extra, ...base.extra }, 6),
    );
    set(
      "contexts",
      cleanContexts({
        ...this.runtime.contexts,
        ...scope._contexts,
        ...ctx.contexts,
        ...base.contexts,
      }),
    );
    set("user", normalize(user, 3));
    set("request", request);
    set(
      "fingerprint",
      Array.isArray(fingerprint)
        ? fingerprint.map((f) => safeString(f))
        : undefined,
    );
    set("sdk", {
      name: SDK_NAME,
      version: SDK_VERSION,
      integrations: [...this.integrations],
      packages: [{ name: SDK_PACKAGE, version: SDK_VERSION }],
    });
    for (const key of Object.keys(base)) {
      if (!KNOWN_KEYS.has(key) && base[key] !== undefined)
        event[key] = base[key];
    }
    return event;
  }

  private async process(event: Event, hint: EventHint): Promise<void> {
    if (this.sampleRate < 1 && Math.random() >= this.sampleRate) {
      this.logger.log("Dropped an event by sampleRate.");
      this.recordLoss("sample_rate", "error");
      return;
    }
    if (this.integrations.includes("Dedupe")) {
      const signature = eventSignature(event);
      if (signature !== undefined && signature === this.previousSignature) {
        this.logger.log("Dropped an event identical to the one before it.");
        this.recordLoss("event_processor", "error");
        return;
      }
      this.previousSignature = signature;
    }
    let final: unknown = event;
    if (this.options.beforeSend) {
      try {
        const result = this.options.beforeSend(event, hint);
        final = isThenable(result) ? await result : result;
      } catch (error) {
        this.logger.error("beforeSend threw, so the event was dropped:", error);
        this.recordLoss("internal_sdk_error", "error");
        return;
      }
      if (!isObject(final)) {
        this.logger.log("beforeSend dropped an event.");
        this.recordLoss("before_send", "error");
        return;
      }
    }
    this.send(this.finish(final as Event));
  }

  /**
   * Makes what beforeSend handed back valid again (a Sentry level, string
   * tags, a sane size) and names the debug ids of the files its frames ran in.
   */
  private finish(event: Event): Event {
    if (!isSentryLevel(event.level)) {
      const choice = chooseLevel(
        [event.level],
        this.levels,
        "error",
        this.logger,
      );
      event.level = choice.level;
      if (choice.custom)
        event.tags = { ...event.tags, [LEVEL_TAG]: choice.custom };
    }
    if (isObject(event.tags)) event.tags = cleanTags(event.tags);
    addDebugImages(event);
    const size = () => safely(() => JSON.stringify(event).length, 0) ?? 0;
    if (size() > MAX_EVENT_CHARS) {
      this.logger.warn(
        "The event is over 1 MB; sending it without breadcrumbs and extra.",
      );
      delete event.breadcrumbs;
      if (size() > MAX_EVENT_CHARS) delete event.extra;
    }
    return event;
  }

  private send(event: Event): void {
    if (!this.sender || !this.dsn) return;
    this.sender.send(eventEnvelope(event, this.dsn));
  }
}
