import { CliError } from "./errors.ts";
import { VERSION } from "./version.ts";

export type Fetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface ClientOptions {
  /** StatOSS's address (baseUrl), with a path in front of /api when it is served under one. */
  url: URL;
  key: string;
  fetch: Fetch;
  sleep?: (ms: number) => Promise<void>;
}

export interface SendOptions {
  json?: unknown;
  form?: FormData;
  /** Safe to send again after a network error or a 502, 503 or 504. */
  idempotent?: boolean;
  timeoutMs?: number;
  /** Ends the request, and any try after it, such as on Ctrl-C. */
  signal?: AbortSignal;
}

const TRIES = 3;
const RETRY_AFTER_MAX_S = 60;

const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** StatOSS's address as given, checked. */
export function baseUrl(raw: string, from: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new CliError(`${from} is not an address: ${raw}`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:")
    throw new CliError(`${from} must start with https://.`);
  url.search = "";
  url.hash = "";
  return url;
}

/**
 * Talks to StatOSS with a bearer API key. The REST API answers errors as
 * {error: {code, message}}, the Sentry-compatible API as {detail}; both
 * become a CliError with the message. The key never leaves the
 * Authorization header.
 */
export class Client {
  readonly base: URL;
  private key: string;
  private fetchFn: Fetch;
  private sleep: (ms: number) => Promise<void>;

  constructor(options: ClientOptions) {
    this.base = options.url;
    this.key = options.key;
    this.fetchFn = options.fetch;
    this.sleep = options.sleep ?? pause;
  }

  /** Waits, as the client waits between tries. */
  wait(ms: number): Promise<void> {
    return this.sleep(ms);
  }

  /** A path under StatOSS's address, its own path kept in front. */
  url(path: string): URL {
    const prefix = this.base.pathname.replace(/\/+$/, "");
    return new URL(`${this.base.origin}${prefix}${path}`);
  }

  async request<T>(
    method: string,
    path: string,
    options: SendOptions = {},
  ): Promise<T> {
    const res = await this.send(method, path, options);
    const text = await res.text();
    let body: unknown = null;
    try {
      body = text === "" ? null : JSON.parse(text);
    } catch {
      body = null;
    }
    if (!res.ok) throw new CliError(this.problem(res, body), 1, res.status);
    if (body === null && text !== "")
      throw new CliError(`${this.base.host} did not answer with JSON.`);
    return body as T;
  }

  private problem(res: Response, body: unknown): string {
    const b = (body ?? {}) as {
      error?: { message?: unknown };
      detail?: unknown;
    };
    const message =
      typeof b.error?.message === "string"
        ? b.error.message
        : typeof b.detail === "string"
          ? b.detail
          : null;
    return (
      message ??
      `${this.base.host} answered ${res.status}${res.statusText ? ` ${res.statusText}` : ""}.`
    );
  }

  private async send(
    method: string,
    path: string,
    options: SendOptions,
  ): Promise<Response> {
    const url = this.url(path);
    const timeoutMs = options.timeoutMs ?? 60_000;
    for (let attempt = 1; ; attempt++) {
      const headers: Record<string, string> = {
        authorization: `Bearer ${this.key}`,
        accept: "application/json",
        "user-agent": `statoss-cli/${VERSION} node/${process.version}`,
      };
      let body: string | FormData | undefined;
      if (options.form) body = options.form;
      else if (options.json !== undefined) {
        headers["content-type"] = "application/json";
        body = JSON.stringify(options.json);
      }
      let res: Response;
      try {
        const timeout = AbortSignal.timeout(timeoutMs);
        res = await this.fetchFn(url, {
          method,
          headers,
          body,
          signal: options.signal
            ? AbortSignal.any([timeout, options.signal])
            : timeout,
        });
      } catch (err) {
        if (options.signal?.aborted) throw err;
        if (options.idempotent && attempt < TRIES) {
          await this.sleep(1000 * attempt);
          continue;
        }
        throw new CliError(this.unreachable(err, timeoutMs));
      }
      if (attempt < TRIES) {
        // The rate limit refuses a request before it does anything.
        if (res.status === 429) {
          const after = Number(res.headers.get("retry-after"));
          await res.body?.cancel();
          await this.sleep(
            1000 *
              (Number.isFinite(after) && after > 0
                ? Math.min(after, RETRY_AFTER_MAX_S)
                : 2 * attempt),
          );
          continue;
        }
        if (options.idempotent && [502, 503, 504].includes(res.status)) {
          await res.body?.cancel();
          await this.sleep(1000 * attempt);
          continue;
        }
      }
      return res;
    }
  }

  private unreachable(err: unknown, timeoutMs: number): string {
    const e = err as {
      name?: string;
      cause?: {
        code?: string;
        message?: string;
        errors?: Array<{ code?: string }>;
      };
    };
    if (e?.name === "TimeoutError")
      return `${this.base.host} did not answer within ${Math.round(timeoutMs / 1000)} seconds.`;
    // fetch says "fetch failed"; why is in its cause, or the attempts under it.
    const why =
      e?.cause?.code ??
      e?.cause?.errors?.find((x) => x?.code)?.code ??
      e?.cause?.message ??
      (err instanceof Error ? err.message : String(err));
    return `Could not reach ${this.base.host}: ${why}`;
  }
}
