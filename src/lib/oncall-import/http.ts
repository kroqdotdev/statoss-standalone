import { ImportError } from "./types";

/**
 * Reading another tool's API for an import: a key in a header, a time
 * limit on each request and on the whole read, a cap on how many requests
 * one read makes, and errors the person can act on. The key never goes
 * into a message or a log.
 */

const TIMEOUT_MS = 15_000;
/** The whole read, well inside the 100 seconds a proxy in front allows. */
export const READ_MS = 60_000;
/** The most requests one read makes: enough for 60 schedules and their parts. */
const MAX_REQUESTS = 400;
/** How many requests run at once. */
export const AT_ONCE = 4;

export interface Reader {
  get<T>(path: string): Promise<T>;
}

export function reader(
  fetchFn: typeof fetch,
  base: string,
  headers: Record<string, string>,
  name: string,
  readMs = READ_MS,
): Reader {
  let made = 0;
  const whole = AbortSignal.timeout(readMs);
  return {
    async get<T>(path: string): Promise<T> {
      if (++made > MAX_REQUESTS)
        throw new ImportError(
          `${name} has more than one import can read at once.`,
        );
      let res: Response;
      try {
        res = await fetchFn(`${base}${path}`, {
          headers: { accept: "application/json", ...headers },
          signal: AbortSignal.any([AbortSignal.timeout(TIMEOUT_MS), whole]),
        });
      } catch {
        throw new ImportError(
          whole.aborted
            ? `${name} took too long to read. Try again.`
            : `${name} did not answer. Try again.`,
        );
      }
      if (res.status === 401)
        throw new ImportError(
          `${name} refused the key. Check it and the region.`,
        );
      if (res.status === 403)
        throw new ImportError(
          `The key cannot read everything the import needs. Use a key with read access to the whole account.`,
        );
      if (res.status === 429)
        throw new ImportError(
          `${name} is limiting requests. Try again in a minute.`,
        );
      if (!res.ok)
        throw new ImportError(`${name} answered ${res.status}. Try again.`);
      try {
        return (await res.json()) as T;
      } catch {
        throw new ImportError(`${name} sent something that is not JSON.`);
      }
    },
  };
}

/** `fn` over `items`, AT_ONCE at a time, the results in the items' order. */
export async function inTurns<T, R>(
  items: T[],
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(AT_ONCE, items.length) }, worker),
  );
  return out;
}
