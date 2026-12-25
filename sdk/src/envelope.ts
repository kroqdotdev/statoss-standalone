import { type Dsn, dsnToString } from "./dsn.js";
import type { SerializedLog } from "./logs.js";
import type { Event } from "./types.js";
import { normalize } from "./utils.js";
import { SDK_NAME, SDK_VERSION } from "./version.js";

export interface DiscardedEvent {
  reason: string;
  category: string;
  quantity: number;
}

export interface EnvelopeHeader {
  event_id?: string;
  sent_at: string;
  dsn: string;
  sdk: { name: string; version: string };
}

export type EventItem = [{ type: "event" }, Event];
export type ClientReportItem = [
  { type: "client_report" },
  { timestamp: number; discarded_events: DiscardedEvent[] },
];
export const LOG_CONTENT_TYPE = "application/vnd.sentry.items.log+json";
export type LogItem = [
  { type: "log"; item_count: number; content_type: typeof LOG_CONTENT_TYPE },
  { version: 2; items: SerializedLog[] },
];
export type EnvelopeItem = EventItem | ClientReportItem | LogItem;
export type Envelope = [EnvelopeHeader, EnvelopeItem[]];

function sdkHeader() {
  return { name: SDK_NAME, version: SDK_VERSION };
}

export function eventEnvelope(event: Event, dsn: Dsn): Envelope {
  return [
    {
      event_id: event.event_id,
      sent_at: new Date().toISOString(),
      dsn: dsnToString(dsn),
      sdk: sdkHeader(),
    },
    [[{ type: "event" }, event]],
  ];
}

export function clientReportEnvelope(
  discarded: DiscardedEvent[],
  dsn: Dsn,
  timestamp = Date.now() / 1000,
): Envelope {
  return [
    {
      sent_at: new Date().toISOString(),
      dsn: dsnToString(dsn),
      sdk: sdkHeader(),
    },
    [[{ type: "client_report" }, { timestamp, discarded_events: discarded }]],
  ];
}

/** Log lines in one envelope, as Sentry's logger sends them. */
export function logEnvelope(logs: SerializedLog[], dsn: Dsn): Envelope {
  return [
    {
      sent_at: new Date().toISOString(),
      dsn: dsnToString(dsn),
      sdk: sdkHeader(),
    },
    [
      [
        {
          type: "log",
          item_count: logs.length,
          content_type: LOG_CONTENT_TYPE,
        },
        { version: 2, items: logs },
      ],
    ],
  ];
}

/** Sentry's rate-limit category for an envelope item. */
export function itemCategory(item: EnvelopeItem): string {
  switch (item[0].type) {
    case "event":
      return "error";
    case "log":
      return "log_item";
    default:
      return "internal";
  }
}

/** How many things an item holds, as client reports count them. */
export function itemQuantity(item: EnvelopeItem): number {
  return item[0].type === "log" ? item[0].item_count : 1;
}

/** True for an envelope of log lines. */
export function isLogEnvelope(envelope: Envelope): boolean {
  return envelope[1].some((item) => item[0].type === "log");
}

function stringify(payload: unknown): string {
  try {
    return JSON.stringify(payload);
  } catch {
    // beforeSend may have put something JSON cannot hold back in.
    return JSON.stringify(normalize(payload, 10));
  }
}

/** Byte for byte what Sentry's serializeEnvelope produces for string payloads. */
export function serializeEnvelope(envelope: Envelope): string {
  const [header, items] = envelope;
  let out = JSON.stringify(header);
  for (const [itemHeader, payload] of items) {
    out += `\n${JSON.stringify(itemHeader)}\n${stringify(payload)}`;
  }
  return out;
}
