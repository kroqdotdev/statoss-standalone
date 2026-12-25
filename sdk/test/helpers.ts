import {
  close,
  init,
  type SchemaSpec,
  type SerializedLog,
} from "../src/index.js";
import type {
  Event,
  InitOptions,
  Transport,
  TransportRequest,
  TransportResponse,
} from "../src/types.js";

export const KEY = "0123456789abcdef0123456789abcdef";
export const DSN = `https://${KEY}@ingest.example.com/42`;

export const NO_INTEGRATIONS = {
  globalHandlers: false,
  console: false,
  fetch: false,
  navigation: false,
  clicks: false,
  dedupe: false,
} as const;

export interface ParsedEnvelope {
  header: Record<string, unknown>;
  items: [Record<string, unknown>, Record<string, unknown>][];
}

export function parseBody(body: string): ParsedEnvelope {
  const lines = body.split("\n");
  const header = JSON.parse(lines[0]) as Record<string, unknown>;
  const items: ParsedEnvelope["items"] = [];
  for (let i = 1; i + 1 < lines.length; i += 2) {
    items.push([JSON.parse(lines[i]), JSON.parse(lines[i + 1])]);
  }
  return { header, items };
}

export interface Harness {
  requests: TransportRequest[];
  envelopes(): ParsedEnvelope[];
  events(): Event[];
  reports(): {
    timestamp: number;
    discarded_events: Record<string, unknown>[];
  }[];
  /** Each log item: its header and its lines. */
  logItems(): { header: Record<string, unknown>; items: SerializedLog[] }[];
  /** Every log line sent, in order. */
  logs(): SerializedLog[];
}

type Respond = (
  request: TransportRequest,
) => TransportResponse | Promise<TransportResponse>;

/** Starts the SDK with a fake transport that records what would be sent. */
export function start(
  options: InitOptions & { schema?: SchemaSpec } = {},
  respond: Respond = () => ({ status: 200 }),
): Harness {
  const { transport, ...harness } = recorder(respond);
  init({
    dsn: DSN,
    integrations: NO_INTEGRATIONS,
    transport,
    ...options,
  });
  return harness;
}

/** A fake transport that records what would be sent, for a test's own init. */
export function recorder(
  respond: Respond = () => ({ status: 200 }),
): Harness & { transport: Transport } {
  const requests: TransportRequest[] = [];
  const transport: Transport = async (request) => {
    requests.push(request);
    return respond(request);
  };
  const envelopes = () => requests.map((r) => parseBody(r.body));
  const payloads = (type: string) =>
    envelopes().flatMap((e) =>
      e.items.filter(([h]) => h.type === type).map(([, p]) => p),
    );
  const logItems = () =>
    envelopes().flatMap((e) =>
      e.items
        .filter(([h]) => h.type === "log")
        .map(([header, payload]) => ({
          header,
          items: payload.items as SerializedLog[],
        })),
    );
  return {
    transport,
    requests,
    envelopes,
    events: () => payloads("event") as Event[],
    reports: () =>
      payloads("client_report") as {
        timestamp: number;
        discarded_events: Record<string, unknown>[];
      }[],
    logItems,
    logs: () => logItems().flatMap((i) => i.items),
  };
}

/** Closes the SDK and forgets all scope state, so tests do not leak into each other. */
export async function reset(): Promise<void> {
  await close(0);
  delete (globalThis as Record<string, unknown>).__statossSdk;
}
