import { parseStack } from "./stack.js";
import type { Event, Exception, Mechanism, StackFrame } from "./types.js";
import {
  summarize,
  isErrorLike,
  isObject,
  normalize,
  safeString,
  safely,
  toStringTag,
  truncate,
} from "./utils.js";

const MAX_CAUSES = 5;

function exceptionFromError(error: Error, mechanism: Mechanism): Exception {
  const name = safely(() => error.name);
  const message = safely(() => error.message);
  const exception: Exception = {
    type: typeof name === "string" && name ? name : "Error",
    value: typeof message === "string" ? truncate(message) : "",
    mechanism,
  };
  const frames = parseStack(safely(() => error.stack));
  if (frames.length) exception.stacktrace = { frames };
  return exception;
}

/** The error and its causes, as Sentry orders them: the thrown one last. */
function exceptionChain(error: Error, mechanism: Mechanism): Exception[] {
  const chain: Error[] = [];
  let current: unknown = error;
  while (
    isErrorLike(current) &&
    chain.length < MAX_CAUSES &&
    !chain.includes(current)
  ) {
    chain.push(current);
    current = safely(() => (current as { cause?: unknown }).cause);
  }
  const values = chain.map((e, i) =>
    exceptionFromError(
      e,
      i === 0
        ? chain.length > 1
          ? { ...mechanism, exception_id: 0 }
          : mechanism
        : {
            type: "chained",
            handled: mechanism.handled,
            source: "cause",
            exception_id: i,
            parent_id: i - 1,
          },
    ),
  );
  return values.reverse();
}

function keysForMessage(value: Record<string, unknown>): string {
  // Only the first keys: the message holds 40 characters of them.
  const keys: string[] = [];
  for (const key in value) {
    if (keys.length >= 100) break;
    if (Object.prototype.hasOwnProperty.call(value, key)) keys.push(key);
  }
  keys.sort();
  let out = "";
  for (const key of keys) {
    const next = out ? `${out}, ${key}` : key;
    if (next.length > 40) return out || truncate(key, 40);
    out = next;
  }
  return out || "[none]";
}

/**
 * Builds an event from anything thrown or rejected, as Sentry's SDKs do:
 * errors with their stacks and causes, other objects and plain values as
 * synthetic exceptions.
 */
export function eventFromUnknown(
  input: unknown,
  mechanism: Mechanism,
  rejection = false,
): Event {
  let value = input;
  const tag = toStringTag(value);
  if (
    tag === "[object ErrorEvent]" &&
    isObject(value) &&
    isErrorLike(value.error)
  ) {
    value = value.error;
  } else if (
    tag === "[object PromiseRejectionEvent]" &&
    isObject(value) &&
    "reason" in value
  ) {
    value = value.reason;
  }

  if (isErrorLike(value)) {
    return { exception: { values: exceptionChain(value, mechanism) } };
  }

  const synthetic = { ...mechanism, synthetic: true };
  if (isObject(value)) {
    const name = safely(() => value.name);
    const message = safely(() => value.message);
    return {
      exception: {
        values: [
          {
            type:
              typeof name === "string" && name
                ? name
                : rejection
                  ? "UnhandledRejection"
                  : "Error",
            value:
              typeof message === "string"
                ? truncate(message)
                : `Object captured as ${rejection ? "promise rejection" : "exception"} ${
                    summarize(value) ?? `with keys: ${keysForMessage(value)}`
                  }`,
            mechanism: synthetic,
          },
        ],
      },
      extra: { __serialized__: normalize(value, 3) },
    };
  }

  const text = safeString(value);
  return {
    exception: {
      values: [
        {
          type: rejection ? "UnhandledRejection" : "Error",
          value: truncate(
            rejection
              ? `Non-Error promise rejection captured with value: ${text}`
              : text,
          ),
          mechanism: synthetic,
        },
      ],
    },
  };
}

/** For a browser error event that carried no Error: the file and line it names. */
export function addInitialFrame(event: Event, frame: StackFrame): Event {
  const first = event.exception?.values[0];
  if (first && !first.stacktrace) first.stacktrace = { frames: [frame] };
  return event;
}
