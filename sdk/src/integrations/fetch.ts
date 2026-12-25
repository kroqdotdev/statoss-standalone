import type { Client } from "../client.js";
import type { SentryLevel } from "../types.js";
import { isObject, isThenable, safely, scrubUrl } from "../utils.js";

type FetchFn = (...args: unknown[]) => Promise<unknown>;

function describe(args: unknown[]): { method: string; url: string } {
  const [input, init] = args;
  let method = "GET";
  let url = "";
  if (typeof input === "string") {
    url = input;
  } else if (isObject(input)) {
    if (typeof input.url === "string") url = input.url;
    else if (typeof input.href === "string") url = input.href;
    if (typeof input.method === "string") method = input.method;
  } else if (input !== undefined) {
    url = String(input);
  }
  if (isObject(init) && typeof init.method === "string") method = init.method;
  return { method: method.toUpperCase(), url };
}

function levelFor(status: number): SentryLevel {
  if (status >= 500) return "error";
  if (status >= 400) return "warning";
  return "info";
}

/** Breadcrumbs for fetch calls: method, URL without secrets, status. */
export function installFetch(client: Client): (() => void) | undefined {
  const g = globalThis as { fetch?: FetchFn };
  const original = g.fetch;
  if (typeof original !== "function") return undefined;

  const wrapper = function (...args: unknown[]): Promise<unknown> {
    const request = safely(() => describe(args));
    const result = original.apply(globalThis, args);
    if (!request || !isThenable(result) || client.isOwnUrl(request.url))
      return result;
    const data = { method: request.method, url: scrubUrl(request.url) };
    return result.then(
      (response) => {
        safely(() => {
          const status =
            isObject(response) && typeof response.status === "number"
              ? response.status
              : 0;
          client.addBreadcrumb(
            {
              type: "http",
              category: "fetch",
              level: levelFor(status),
              data: { ...data, status_code: status },
            },
            { input: args, response },
          );
        });
        return response;
      },
      (error: unknown) => {
        safely(() =>
          client.addBreadcrumb(
            { type: "http", category: "fetch", level: "error", data },
            { input: args, error },
          ),
        );
        throw error;
      },
    );
  };
  g.fetch = wrapper;

  return () => {
    if (g.fetch === wrapper) g.fetch = original;
  };
}
