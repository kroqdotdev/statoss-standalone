import type { Envelope, EnvelopeItem } from "./envelope.ts";
import type { AppKey } from "./keys.ts";
import {
  APP_RATE_PER_MINUTE,
  type Buckets,
  type Quotas,
  type Refusal,
  appCap,
  appQuotaRefusal,
  appRateRefusal,
  quotaRefusal,
  rateLimitsHeader,
  rateRefusal,
} from "./limits.ts";
import {
  clampTime,
  cut,
  hexId,
  normalizeEvent,
  parseTime,
  randomHexId,
} from "./normalize.ts";
import {
  type LogDeps,
  LOG_LINES_MAX,
  type LogRefusal,
  takeLogs,
} from "./logs.ts";
import type { Outcomes } from "./outcomes.ts";
import {
  type FeedbackRow,
  TABLE,
  checkInLine,
  eventLine,
  feedbackLine,
} from "./rows.ts";
import { scrubCards, scrubUrl } from "./scrub.ts";
import { readOtelLog, readSentryLogs } from "./sentrylogs.ts";
import { type Stack, type Symbolicator, wanted } from "./symbolicate.ts";
import type { Writer } from "./writer.ts";

/**
 * What intake does with each item of an envelope: events are kept, feedback and check-ins go to
 * their tables, client reports add to the outcomes, and the rest is taken
 * and dropped. Every item is counted in the outcomes. Events with frames a
 * source map covers wait for their maps in a MapQueue first.
 */

/** An event item past this is dropped as invalid, too_large. */
export const ITEM_MAX = 1024 * 1024;
/** Client reports taken per app and minute; the rest are dropped unread. */
export const REPORTS_PER_MINUTE = 60;
/** A client report is a short list; past this it is not read. */
const REPORT_MAX = 64 * 1024;
const REPORT_ENTRIES_MAX = 50;
/** What one entry of a client report may count. */
export const REPORT_QUANTITY_MAX = 1_000_000;
/** What a dropped item's item_count is believed up to. */
export const ITEM_COUNT_MAX = 1_000;

/**
 * Sentry's discard reasons (develop.sentry.dev, "Client Reports"); any
 * other counts as "other", so a report cannot make up new rows.
 */
const DISCARD_REASONS = new Set([
  "queue_overflow",
  "cache_overflow",
  "buffer_overflow",
  "ratelimit_backoff",
  "network_error",
  "sample_rate",
  "before_send",
  "event_processor",
  "send_error",
  "internal_sdk_error",
  "insufficient_data",
  "backpressure",
]);

/** Sentry's data categories, as SDKs name them; any other is "other". */
const CATEGORIES = new Set([
  "default",
  "error",
  "transaction",
  "security",
  "attachment",
  "session",
  "profile",
  "profile_chunk",
  "replay",
  "monitor",
  "span",
  "feedback",
  "user_report_v2",
  "log_item",
  "log_byte",
  "metric_bucket",
  "trace_metric",
  "internal",
]);

export interface Sender {
  key: AppKey;
  received: number;
  /** CF-Connecting-IP, or empty. */
  clientIp: string;
}

export interface Deps {
  buckets: Buckets;
  quotas: Quotas;
  /**
   * Errors accepted this month per app (keyed by its number), against the
   * app's share of the team's quota; the team's own count is `quotas`.
   */
  appQuotas: Quotas;
  writer: Writer;
  outcomes: Outcomes;
  stats: Stats;
  /** Without one, events are written as they came. */
  mapper?: MapQueue;
  /** Without them, log items are taken and dropped as before logs. */
  logs?: LogDeps;
  /** APP_RATE_PER_MINUTE unless set (the tests). */
  appRate?: number;
}

/** Counted for the line logged each minute. */
export interface Stats {
  accepted: number;
  refused: number;
  invalid: number;
  feedback: number;
  checkIns: number;
  filtered: number;
  /** Events with frames to map: mapped, not (no map, or no answer), and past the queue. */
  mapped: number;
  unmapped: number;
  mapQueueFull: number;
}

export function newStats(): Stats {
  return {
    accepted: 0,
    refused: 0,
    invalid: 0,
    feedback: 0,
    checkIns: 0,
    filtered: 0,
    mapped: 0,
    unmapped: 0,
    mapQueueFull: 0,
  };
}

/** Events waiting for their maps, at most, by count and by their size as sent. */
export const MAP_QUEUE_EVENTS = 500;
export const MAP_QUEUE_BYTES = 8 * 1024 * 1024;
/**
 * One app's share of the count, held for it whatever the others do. Past
 * it an app takes only room that leaves two shares free, so one app's
 * burst can wait for a map's first read without leaving the others
 * unmapped.
 */
export const MAP_QUEUE_PER_APP = 100;
/** Events mapped at once that may read maps; each reads one map or source at a time. */
export const MAP_CONCURRENCY = 2;
/**
 * Events mapped at once besides, whose maps were all cached when they
 * started: they mostly read nothing, or a source, so a burst drains once
 * its map is in. Up to 10 reads can run at once with these.
 */
export const MAP_CACHED_CONCURRENCY = 8;
/** After this an event's mapping reads nothing more; a read stops after 5 s. */
export const MAP_TIMEOUT_MS = 5_000;

export interface MapJob {
  app: number;
  stacks: Stack[];
  /** The event's size as sent. */
  bytes: number;
  /** Writes the event, mapped or not. */
  done: (mapped: boolean) => void;
}

export interface MapQueueOptions {
  events?: number;
  bytes?: number;
  perApp?: number;
  concurrency?: number;
  cachedConcurrency?: number;
  timeout?: number;
  now?: () => number;
  log?: (message: string) => void;
}

/**
 * Events whose frames wait for source maps (symbolicate.ts). The SDK has
 * its answer by then: each event goes to the writer once mapped, or as it
 * came when its maps are not there or ClickHouse does not answer. Past
 * the count or the bytes, or past the app's share while that would leave
 * less than two shares free, `add` refuses and the caller writes the
 * event as it came.
 */
export class MapQueue {
  private symbolicator: Symbolicator;
  private maxEvents: number;
  private maxBytes: number;
  private maxPerApp: number;
  private concurrency: number;
  private cachedConcurrency: number;
  private timeout: number;
  private now: () => number;
  private log: (message: string) => void;
  private waiting: MapJob[] = [];
  private running = 0;
  /** Of `running`, those started because their maps were all cached. */
  private runningCached = 0;
  private apps = new Map<number, number>();
  /** Bytes of the events waiting or being mapped. */
  bytes = 0;

  constructor(symbolicator: Symbolicator, options: MapQueueOptions = {}) {
    this.symbolicator = symbolicator;
    this.maxEvents = options.events ?? MAP_QUEUE_EVENTS;
    this.maxBytes = options.bytes ?? MAP_QUEUE_BYTES;
    this.maxPerApp = options.perApp ?? MAP_QUEUE_PER_APP;
    this.concurrency = options.concurrency ?? MAP_CONCURRENCY;
    this.cachedConcurrency =
      options.cachedConcurrency ?? MAP_CACHED_CONCURRENCY;
    this.timeout = options.timeout ?? MAP_TIMEOUT_MS;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? (() => {});
  }

  /** Events waiting or being mapped. */
  get size(): number {
    return this.waiting.length + this.running;
  }

  add(job: MapJob): boolean {
    const own = this.apps.get(job.app) ?? 0;
    if (
      this.size >= this.maxEvents ||
      this.bytes + job.bytes > this.maxBytes ||
      (own >= this.maxPerApp && !this.roomPastShare(job.bytes))
    )
      return false;
    this.waiting.push(job);
    this.bytes += job.bytes;
    this.apps.set(job.app, own + 1);
    this.next();
    return true;
  }

  /**
   * For a stop: waits until `deadline` for the queue to empty, then
   * writes the events still waiting as they came.
   */
  async drain(deadline: number): Promise<void> {
    while (this.size && this.now() < deadline)
      await new Promise((r) => setTimeout(r, 25));
    for (const job of this.waiting.splice(0)) this.finish(job, false);
  }

  /**
   * Whether an app past its share may wait with `bytes` more: the count
   * and the bytes still leave two shares free for the others.
   */
  private roomPastShare(bytes: number): boolean {
    const shares = 2 * this.maxPerApp;
    const shareBytes = (shares * this.maxBytes) / this.maxEvents;
    return (
      this.size + 1 + shares <= this.maxEvents &&
      this.bytes + bytes + shareBytes <= this.maxBytes
    );
  }

  private next(): void {
    while (this.running < this.concurrency && this.waiting.length) {
      const job = this.waiting.shift()!;
      this.running++;
      void this.run(job, false);
    }
    // The slots are reading; events whose maps are in need none of that.
    for (
      let i = 0;
      i < this.waiting.length && this.runningCached < this.cachedConcurrency;
    ) {
      const job = this.waiting[i];
      if (!this.symbolicator.cached(job.app, job.stacks)) {
        i++;
        continue;
      }
      this.waiting.splice(i, 1);
      this.running++;
      this.runningCached++;
      void this.run(job, true);
    }
  }

  private async run(job: MapJob, cached: boolean): Promise<void> {
    let mapped = 0;
    try {
      mapped = await this.symbolicator.map(
        job.app,
        job.stacks,
        this.now() + this.timeout,
      );
    } catch (e) {
      this.log(`source maps: ${e instanceof Error ? e.name : "error"}`);
    }
    this.running--;
    if (cached) this.runningCached--;
    this.finish(job, mapped > 0);
    this.next();
  }

  private finish(job: MapJob, mapped: boolean): void {
    this.bytes -= job.bytes;
    const own = (this.apps.get(job.app) ?? 1) - 1;
    if (own) this.apps.set(job.app, own);
    else this.apps.delete(job.app);
    try {
      job.done(mapped);
    } catch (e) {
      this.log(
        `source maps: writing failed (${e instanceof Error ? e.name : "error"})`,
      );
    }
  }
}

export interface Answer {
  status: number;
  body: string;
  headers: Record<string, string>;
}

/** Items taken and dropped, with the category their outcome is counted in. */
const DROPPED: Record<string, string> = {
  transaction: "transaction",
  span: "span",
  session: "session",
  sessions: "session",
  replay_event: "replay",
  replay_recording: "replay",
  profile: "profile",
  profile_chunk: "profile_chunk",
  statsd: "metric_bucket",
  metric_buckets: "metric_bucket",
  trace_metric: "trace_metric",
  log: "log_item",
  otel_log: "log_item",
  attachment: "attachment",
};

/** The categories a refused item is limited under, for the SDK to back off. */
const LIMITED_AS: Record<string, string[]> = {
  event: ["error", "default"],
  feedback: ["feedback"],
  check_in: ["monitor"],
  log: ["log_item"],
};

type Json = Record<string, unknown>;

class Run {
  sender: Sender;
  deps: Deps;
  /** The first event's id, for the answer. */
  eventId: string | null = null;
  sawEvent = false;
  /** Log lines this envelope may still bring (LOG_LINES_MAX in all). */
  logLines = LOG_LINES_MAX;
  refusals = new Map<string, { categories: Set<string>; refusal: Refusal }>();

  constructor(sender: Sender, deps: Deps) {
    this.sender = sender;
    this.deps = deps;
  }

  get app(): number {
    return this.sender.key.appNum;
  }

  count(category: string, outcome: string, reason = "", quantity = 1): void {
    this.deps.outcomes.add(
      this.app,
      category,
      outcome,
      reason,
      quantity,
      this.sender.received,
    );
  }

  refuse(kind: string, refusal: Refusal): void {
    const id = `${refusal.scope}:${refusal.reason}`;
    const entry = this.refusals.get(id) ?? {
      categories: new Set<string>(),
      refusal,
    };
    for (const c of LIMITED_AS[kind]) entry.categories.add(c);
    this.refusals.set(id, entry);
    this.deps.stats.refused++;
  }

  answer(): Answer {
    const headers: Record<string, string> = {};
    if (this.refusals.size) {
      const list = [...this.refusals.values()].map((r) => ({
        categories: [...r.categories],
        refusal: r.refusal,
      }));
      headers["Retry-After"] = String(
        Math.max(...list.map((r) => r.refusal.retryAfter)),
      );
      headers["X-Sentry-Rate-Limits"] = rateLimitsHeader(list);
      const quota = list.some((r) => r.refusal.reason === "usage_exceeded");
      const share = list.some((r) => r.refusal.reason === "app_quota");
      const cap = list.some((r) => r.refusal.reason === "daily_cap");
      return {
        status: 429,
        headers,
        body: JSON.stringify({
          detail: quota
            ? "monthly quota reached"
            : share
              ? "app's share of the monthly quota reached"
              : cap
                ? "daily log cap reached"
                : "rate limited",
        }),
      };
    }
    return {
      status: 200,
      headers,
      body: JSON.stringify(this.eventId ? { id: this.eventId } : {}),
    };
  }

  /**
   * The team's month first, then the app's share of it, so a team or an
   * app over its quota does not use up the key's tokens, then the key's
   * rate and the app's, a token from each or from neither: an event
   * refused by one has not used up the other's. Feedback and check-ins
   * have buckets of their own, so a burst of errors cannot crowd out
   * check-ins.
   */
  allowed(kind: "event" | "feedback" | "check_in", category: string): boolean {
    const { key, received } = this.sender;
    const { quotas, appQuotas, buckets } = this.deps;
    if (kind === "event") {
      if (!quotas.allows(key.teamId, key.monthlyQuota, received)) {
        this.count(category, "rate_limited", "usage_exceeded");
        this.refuse(kind, quotaRefusal(received));
        return false;
      }
      const cap = appCap(key.monthlyQuota, key.appShare);
      if (!appQuotas.allows(String(key.appNum), cap, received)) {
        this.count(category, "rate_limited", "app_quota");
        this.refuse(kind, appQuotaRefusal(received));
        return false;
      }
    }
    const what = kind === "event" ? "events" : "other";
    const refused = buckets.takeEach(
      [
        { name: `${key.key}:${what}`, perMinute: key.ratePerMinute },
        {
          name: `app:${key.appNum}:${what}`,
          perMinute: this.deps.appRate ?? APP_RATE_PER_MINUTE,
        },
      ],
      received,
    );
    if (refused >= 0) {
      this.count(category, "rate_limited", "rate_limited");
      this.refuse(kind, refused === 0 ? rateRefusal() : appRateRefusal());
      return false;
    }
    return true;
  }

  /** Over ITEM_MAX, counted as invalid. */
  oversized(payload: Buffer, category: string): boolean {
    if (payload.length <= ITEM_MAX) return false;
    this.invalid(category, "too_large");
    return true;
  }

  /** The payload as a JSON object, or null after counting it invalid. */
  json(payload: Buffer, category: string): Json | null {
    try {
      const value: unknown = JSON.parse(payload.toString("utf8"));
      if (value && typeof value === "object" && !Array.isArray(value))
        return value as Json;
    } catch {
      // Counted below.
    }
    this.count(category, "invalid", "invalid_json");
    this.deps.stats.invalid++;
    return null;
  }

  /**
   * One event an envelope, as Sentry takes them. The limits are decided
   * before the item is read, so a refused one costs nothing; until it is
   * read, an item naming "exception" counts as an error.
   */
  event(payload: Buffer, headerEventId: unknown): void {
    if (this.sawEvent) return this.invalid("error", "duplicate_item");
    this.sawEvent = true;
    const fallbackId = hexId(headerEventId);
    this.eventId = fallbackId;
    const category = payload.includes('"exception"') ? "error" : "default";
    if (this.oversized(payload, category)) return;
    if (!this.allowed("event", category)) return;
    const raw = this.json(payload, category);
    if (!raw) return;
    if (raw.type === "transaction") return this.dropped("transaction", 1);
    if (raw.type === "feedback") return this.feedbackEvent(raw);
    const { mapper, stats } = this.deps;
    const stacks = mapper ? wanted(raw) : null;
    if (!mapper || !stacks) return this.store(raw, fallbackId, category);
    // Written after the answer, so the id it gives is fixed now.
    const eventId = hexId(raw.event_id) ?? fallbackId ?? randomHexId();
    this.eventId = eventId;
    const queued = mapper.add({
      app: this.app,
      stacks,
      bytes: payload.length,
      done: (mapped) => {
        stats[mapped ? "mapped" : "unmapped"]++;
        this.store(raw, eventId, category);
      },
    });
    if (queued) return;
    stats.mapQueueFull++;
    this.store(raw, eventId, category);
  }

  /** The event normalized, grouped, written and counted. */
  store(raw: Json, eventId: string | null, category: string): void {
    const { key, received, clientIp } = this.sender;
    const n = normalizeEvent(raw, {
      received,
      clientIp,
      eventId: eventId ?? undefined,
    });
    if (!n) {
      this.count(category, "invalid", "too_large");
      this.deps.stats.invalid++;
      return;
    }
    this.eventId = n.event.eventId;
    this.deps.writer.push(TABLE.events, {
      line: eventLine(key, n),
      app: key.appNum,
      category: n.event.type,
    });
    this.count(n.event.type, "accepted");
    this.deps.quotas.count(key.teamId, received);
    this.deps.appQuotas.count(String(key.appNum), received);
    this.deps.stats.accepted++;
  }

  /** The newer feedback, already let through: contexts.feedback. */
  feedbackEvent(raw: Json): void {
    const fb = obj(obj(raw.contexts)?.feedback);
    const message = fb ? text(fb.message) : "";
    if (!fb || !message) return this.invalid("feedback", "missing_message");
    const user = obj(raw.user) ?? {};
    const request = obj(raw.request) ?? {};
    this.feedback({
      feedbackId: hexId(raw.event_id) ?? randomHexId(),
      eventId: hexId(fb.associated_event_id) ?? "",
      ts: clampTime(parseTime(raw.timestamp), this.sender.received),
      name: text(fb.name) || text(user.name) || text(user.username),
      email: text(fb.contact_email) || text(user.email),
      message,
      url: scrubUrl(text(fb.url) || text(request.url)),
      environment: text(raw.environment),
      release: text(raw.release),
    });
  }

  /** The older user report: event_id, name, email and comments. */
  userReport(payload: Buffer): void {
    if (this.oversized(payload, "feedback")) return;
    if (!this.allowed("feedback", "feedback")) return;
    const raw = this.json(payload, "feedback");
    if (!raw) return;
    const message = text(raw.comments);
    if (!message) return this.invalid("feedback", "missing_message");
    this.feedback({
      feedbackId: randomHexId(),
      eventId: hexId(raw.event_id) ?? "",
      ts: this.sender.received,
      name: text(raw.name),
      email: text(raw.email),
      message,
      url: "",
      environment: "",
      release: "",
    });
  }

  feedback(row: FeedbackRow): void {
    const { key } = this.sender;
    row.message = scrubCards(row.message);
    this.deps.writer.push(TABLE.feedback, {
      line: feedbackLine(key, row),
      app: key.appNum,
      category: "feedback",
    });
    this.count("feedback", "accepted");
    this.deps.stats.feedback++;
  }

  checkIn(payload: Buffer): void {
    if (this.oversized(payload, "monitor")) return;
    if (!this.allowed("check_in", "monitor")) return;
    const raw = this.json(payload, "monitor");
    if (!raw) return;
    const slug = text(raw.monitor_slug);
    const status = text(raw.status);
    if (!slug || !status) return this.invalid("monitor", "missing_fields");
    const { key, received } = this.sender;
    const duration = raw.duration;
    this.deps.writer.push(TABLE.checkIns, {
      line: checkInLine(key, {
        ts: received,
        checkInId: text(raw.check_in_id),
        monitorSlug: slug,
        status,
        durationSeconds:
          typeof duration === "number" &&
          Number.isFinite(duration) &&
          duration > 0
            ? duration
            : 0,
        environment: text(raw.environment),
      }),
      app: key.appNum,
      category: "monitor",
    });
    this.count("monitor", "accepted");
    this.deps.stats.checkIns++;
  }

  /**
   * What an SDK says it dropped: client_discard, its reason and category.
   * Reports have a small bucket of their own and past it are dropped
   * unread; they are the SDK's bookkeeping, not the app's data.
   */
  clientReport(payload: Buffer): void {
    const { key, received } = this.sender;
    if (payload.length > REPORT_MAX) return;
    const bucket = `${key.appNum}:reports`;
    if (!this.deps.buckets.take(bucket, REPORTS_PER_MINUTE, received)) return;
    const raw = this.json(payload, "internal");
    if (!raw || !Array.isArray(raw.discarded_events)) return;
    for (const d of raw.discarded_events.slice(0, REPORT_ENTRIES_MAX)) {
      const o = obj(d);
      const quantity = o?.quantity;
      if (
        !o ||
        typeof quantity !== "number" ||
        !Number.isInteger(quantity) ||
        quantity <= 0
      )
        continue;
      this.count(
        known(CATEGORIES, o.category),
        "client_discard",
        known(DISCARD_REASONS, o.reason),
        Math.min(quantity, REPORT_QUANTITY_MAX),
      );
    }
  }

  /**
   * A `log` item (up to 100 lines) or an `otel_log` item (one), when the
   * team has logs; else taken and dropped, as before logs.
   */
  logs(item: EnvelopeItem): void {
    const { logs } = this.deps;
    const { key, received } = this.sender;
    const counted = itemCount(item.header);
    if (!logs) return this.dropped("log_item", counted);
    if (!key.logsOn) {
      this.count("log_item", "filtered", "logs_off", counted);
      this.deps.stats.filtered++;
      return;
    }
    const max = Math.max(0, Math.min(this.logLines, LOG_LINES_MAX));
    let total: number;
    let lines: Parameters<typeof takeLogs>[0]["lines"];
    if (item.type === "otel_log") {
      total = 1;
      lines = max ? [readOtelLog(item.payload)] : [];
    } else {
      const read = readSentryLogs(item.payload, max);
      if (!read) return this.invalid("log_item", "invalid_json");
      ({ total, lines } = read);
    }
    this.logLines -= lines.length;
    const result = takeLogs(
      { total, lines, rawBytes: item.payload.length },
      key,
      logs,
      { received, countBusy: true },
    );
    if (result.refusal) this.refuseLogs(result.refusal);
  }

  refuseLogs(r: LogRefusal): void {
    this.refuse("log", {
      scope: r.reason === "daily_cap" ? "organization" : "key",
      reason: r.reason,
      retryAfter: r.retryAfter,
    });
  }

  dropped(category: string, quantity: number): void {
    this.count(category, "filtered", "not_stored", quantity);
    this.deps.stats.filtered++;
  }

  invalid(category: string, reason: string): void {
    this.count(category, "invalid", reason);
    this.deps.stats.invalid++;
  }

  item(item: EnvelopeItem, envelopeEventId: unknown): void {
    switch (item.type) {
      case "event":
        return this.event(item.payload, envelopeEventId);
      case "feedback": {
        if (this.oversized(item.payload, "feedback")) return;
        if (!this.allowed("feedback", "feedback")) return;
        const raw = this.json(item.payload, "feedback");
        if (raw) this.feedbackEvent(raw);
        return;
      }
      case "user_report":
        return this.userReport(item.payload);
      case "check_in":
        return this.checkIn(item.payload);
      case "client_report":
        return this.clientReport(item.payload);
      case "log":
      case "otel_log":
        return this.logs(item);
      default:
        return this.dropped(
          DROPPED[item.type] ?? "other",
          itemCount(item.header),
        );
    }
  }
}

export function ingestEnvelope(
  envelope: Envelope,
  sender: Sender,
  deps: Deps,
): Answer {
  const run = new Run(sender, deps);
  // Sentry answers with the header's id even when no event came with it.
  run.eventId = hexId(envelope.header.event_id);
  for (const item of envelope.items) run.item(item, envelope.header.event_id);
  // Items past MAX_ITEMS were not read; counted once, for the envelope.
  if (envelope.more) run.invalid("other", "too_many_items");
  return run.answer();
}

/** The older store endpoint: the body is one event. */
export function ingestStore(body: Buffer, sender: Sender, deps: Deps): Answer {
  const run = new Run(sender, deps);
  run.event(body, undefined);
  return run.answer();
}

/** An item header's item_count, believed up to ITEM_COUNT_MAX; 1 without one. */
function itemCount(header: Record<string, unknown>): number {
  const count = header.item_count;
  return typeof count === "number" && Number.isInteger(count) && count > 0
    ? Math.min(count, ITEM_COUNT_MAX)
    : 1;
}

function obj(v: unknown): Json | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : null;
}

/** `value` when it is one of `words`, else "other". */
function known(words: Set<string>, value: unknown): string {
  return typeof value === "string" && words.has(value) ? value : "other";
}

function text(v: unknown): string {
  if (typeof v === "string") return cut(v.trim());
  if (typeof v === "number") return String(v);
  return "";
}
