import {
  type Envelope,
  isLogEnvelope,
  itemCategory,
  itemQuantity,
  serializeEnvelope,
} from "./envelope.js";
import type { Logger } from "./logger.js";
import {
  isRateLimited,
  type RateLimits,
  updateRateLimits,
} from "./ratelimit.js";
import type { Transport, TransportResponse } from "./types.js";
import { safely, unref } from "./utils.js";

export const QUEUE_LIMIT = 30;
/** Of the queue, what log envelopes may take, so a flood of lines never pushes out an error. */
export const LOG_QUEUE_LIMIT = 10;
export const CONCURRENCY = 5;
const REQUEST_TIMEOUT_MS = 30_000;
// Browsers refuse keepalive requests past 64 KiB in flight in total.
const KEEPALIVE_BYTES = 60_000;
const KEEPALIVE_REQUESTS = 15;

type FetchLike = (
  url: string,
  init: Record<string, unknown>,
) => Promise<{
  status: number;
  headers: { get(name: string): string | null };
  body?: { cancel?: () => Promise<void> } | null;
}>;

/** The default transport: fetch, called on globalThis (Workers refuse any other this). */
export function fetchTransport(browserLike: boolean): Transport {
  return async (request) => {
    const fetchFn = (globalThis as { fetch?: FetchLike }).fetch;
    if (typeof fetchFn !== "function")
      throw new Error("fetch is not available");
    const controller =
      typeof AbortController === "function" ? new AbortController() : undefined;
    const timer = controller
      ? setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
      : undefined;
    unref(timer);
    // Workers reject RequestInit fields they do not implement, so only browsers get the extra ones.
    const init: Record<string, unknown> = {
      method: "POST",
      headers: request.headers,
      body: request.body,
    };
    if (controller) init.signal = controller.signal;
    if (browserLike) {
      init.keepalive = request.keepalive;
      init.referrerPolicy = "strict-origin";
    }
    try {
      const response = await fetchFn.call(globalThis, request.url, init);
      // Free the connection: nobody reads the answer.
      safely(() => void response.body?.cancel?.().catch(() => undefined));
      return { status: response.status, headers: response.headers };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
}

function header(response: TransportResponse, name: string): string | null {
  const headers = response.headers;
  if (!headers) return null;
  if (typeof (headers as { get?: unknown }).get === "function") {
    return (headers as { get(n: string): string | null }).get(name);
  }
  for (const [key, value] of Object.entries(
    headers as Record<string, string | null | undefined>,
  )) {
    if (key.toLowerCase() === name) return value ?? null;
  }
  return null;
}

export type RecordLoss = (
  reason: string,
  category: string,
  quantity?: number,
) => void;

export interface SenderOptions {
  url: string;
  headers: Record<string, string>;
  browserLike: boolean;
  transport: Transport;
  recordLoss: RecordLoss;
  logger: Logger;
}

/**
 * Sends envelopes in order of arrival, a few at a time, keeping at most 30
 * waiting or in flight, of them at most 10 of log lines. Whatever cannot
 * be sent is counted for client reports.
 */
export class Sender {
  private readonly queue: Envelope[] = [];
  private active = 0;
  /** Log envelopes waiting or in flight. */
  private logs = 0;
  private limits: RateLimits = {};
  private waiters: (() => void)[] = [];
  private keepaliveBytes = 0;
  private keepaliveCount = 0;

  constructor(private readonly options: SenderOptions) {}

  send(envelope: Envelope): void {
    const allowed = this.withoutLimited(envelope);
    if (!allowed) return;
    const log = isLogEnvelope(allowed);
    if (
      this.queue.length + this.active >= QUEUE_LIMIT ||
      (log && this.logs >= LOG_QUEUE_LIMIT)
    ) {
      this.options.logger.warn("Dropped an envelope: the send queue is full.");
      this.lose(allowed, "queue_overflow");
      return;
    }
    if (log) this.logs++;
    this.queue.push(allowed);
    this.pump();
  }

  /** Resolves true once nothing waits or is in flight, false if timeoutMs passes first. */
  flush(timeoutMs: number): Promise<boolean> {
    if (this.idle()) return Promise.resolve(true);
    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          resolve(false);
        }
      }, timeoutMs);
      unref(timer);
      this.waiters.push(() => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(true);
        }
      });
    });
  }

  /** @internal for tests */
  get rateLimits(): RateLimits {
    return this.limits;
  }

  private idle(): boolean {
    return this.active === 0 && this.queue.length === 0;
  }

  private notify(): void {
    if (!this.idle()) return;
    const waiters = this.waiters;
    this.waiters = [];
    for (const waiter of waiters) waiter();
  }

  /** Drops the items whose category is rate limited; undefined when none is left. */
  private withoutLimited(envelope: Envelope): Envelope | undefined {
    const now = Date.now();
    const items = envelope[1].filter((item) => {
      const category = itemCategory(item);
      if (!isRateLimited(this.limits, category, now)) return true;
      if (category !== "internal")
        this.options.recordLoss(
          "ratelimit_backoff",
          category,
          itemQuantity(item),
        );
      return false;
    });
    if (items.length < envelope[1].length) {
      this.options.logger.warn("Held back by a rate limit from the server.");
    }
    return items.length ? [envelope[0], items] : undefined;
  }

  private pump(): void {
    while (this.active < CONCURRENCY && this.queue.length > 0) {
      const waited = this.queue.shift() as Envelope;
      const log = isLogEnvelope(waited);
      // A 429 may have come in while it waited.
      const next = this.withoutLimited(waited);
      if (!next) {
        if (log) this.logs--;
        continue;
      }
      this.active++;
      const done = () => {
        this.active--;
        if (log) this.logs--;
        this.pump();
      };
      void this.deliver(next).then(done, done);
    }
    this.notify();
  }

  private async deliver(envelope: Envelope): Promise<void> {
    const { logger } = this.options;
    let body: string;
    try {
      body = serializeEnvelope(envelope);
    } catch (error) {
      logger.error("Could not serialise an envelope:", error);
      this.lose(envelope, "internal_sdk_error");
      return;
    }
    const keepalive =
      this.options.browserLike &&
      this.keepaliveBytes + body.length <= KEEPALIVE_BYTES &&
      this.keepaliveCount < KEEPALIVE_REQUESTS;
    if (keepalive) {
      this.keepaliveBytes += body.length;
      this.keepaliveCount++;
    }
    try {
      const response = await this.options.transport({
        url: this.options.url,
        headers: this.options.headers,
        body,
        keepalive,
      });
      const status =
        typeof response?.status === "number" ? response.status : 200;
      this.limits = updateRateLimits(
        this.limits,
        status,
        header(response, "x-sentry-rate-limits"),
        header(response, "retry-after"),
        Date.now(),
      );
      if (status === 413 || status >= 500) {
        // The server did not keep it.
        logger.warn(
          `The server answered ${status}; the envelope was not stored.`,
        );
        this.lose(envelope, "send_error");
      } else if (status === 429) {
        logger.warn(
          "The server is rate limiting this app; waiting before sending again.",
        );
      } else if (status < 200 || status >= 300) {
        logger.warn(`The server answered ${status}.`);
      } else {
        logger.log(
          `Sent an envelope (${envelope[1].map((i) => i[0].type).join(", ")}).`,
        );
      }
    } catch (error) {
      logger.warn("Could not reach the server:", error);
      this.lose(envelope, "network_error");
    } finally {
      if (keepalive) {
        this.keepaliveBytes -= body.length;
        this.keepaliveCount--;
      }
    }
  }

  private lose(envelope: Envelope, reason: string): void {
    for (const item of envelope[1]) {
      const category = itemCategory(item);
      // A lost client report is not reported again.
      if (category !== "internal")
        this.options.recordLoss(reason, category, itemQuantity(item));
    }
  }
}
