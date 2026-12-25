/**
 * Sentry's envelope format (develop.sentry.dev/sdk/data-model/envelopes):
 * a JSON header line, then items, each a JSON header line and a payload.
 * A payload is `length` bytes when the item header says so, else the rest
 * of its line. Payloads stay bytes: an attachment may hold anything.
 */

export interface EnvelopeItem {
  /** The item header's `type`; empty when it had none. */
  type: string;
  header: Record<string, unknown>;
  payload: Buffer;
}

export interface Envelope {
  header: Record<string, unknown>;
  items: EnvelopeItem[];
  /** True when items past MAX_ITEMS were left unread. */
  more: boolean;
}

export class EnvelopeError extends Error {}

/** Items read from one envelope; an SDK sends one event and a few more. */
export const MAX_ITEMS = 100;
export const MAX_ENVELOPE_HEADER = 64 * 1024;
export const MAX_ITEM_HEADER = 16 * 1024;

const NL = 0x0a;
const CR = 0x0d;

export function parseEnvelope(buf: Buffer, maxItems = MAX_ITEMS): Envelope {
  const headerEnd = lineEnd(buf, 0);
  if (headerEnd > MAX_ENVELOPE_HEADER)
    throw new EnvelopeError("envelope header too long");
  const header = jsonObject(buf.subarray(0, headerEnd), "envelope header");
  const items: EnvelopeItem[] = [];
  let pos = headerEnd + 1;
  for (;;) {
    // Blank lines between items and at the end are let through.
    while (pos < buf.length && isBlank(buf[pos])) pos++;
    if (pos >= buf.length) break;
    if (items.length >= maxItems) return { header, items, more: true };
    const end = lineEnd(buf, pos);
    if (end - pos > MAX_ITEM_HEADER)
      throw new EnvelopeError("item header too long");
    const itemHeader = jsonObject(buf.subarray(pos, end), "item header");
    const start = Math.min(end + 1, buf.length);
    const length = itemHeader.length;
    let payload: Buffer;
    if (length === undefined || length === null) {
      const payloadEnd = lineEnd(buf, start);
      payload = trimCr(buf.subarray(start, payloadEnd));
      pos = payloadEnd + 1;
    } else {
      if (typeof length !== "number" || !Number.isInteger(length) || length < 0)
        throw new EnvelopeError("invalid item length");
      if (start + length > buf.length)
        throw new EnvelopeError("item longer than the envelope");
      payload = buf.subarray(start, start + length);
      pos = start + length;
      // A payload with a length ends with a newline, or the envelope does.
      if (pos < buf.length && buf[pos] === CR && buf[pos + 1] === NL) pos++;
      if (pos < buf.length && buf[pos] !== NL)
        throw new EnvelopeError("no newline after an item");
      pos++;
    }
    const type = typeof itemHeader.type === "string" ? itemHeader.type : "";
    items.push({ type, header: itemHeader, payload });
  }
  return { header, items, more: false };
}

/** The index of the newline ending the line at `from`, or the length. */
function lineEnd(buf: Buffer, from: number): number {
  const i = buf.indexOf(NL, from);
  return i === -1 ? buf.length : i;
}

function isBlank(byte: number): boolean {
  return byte === NL || byte === CR || byte === 0x20 || byte === 0x09;
}

function trimCr(line: Buffer): Buffer {
  return line.length && line[line.length - 1] === CR
    ? line.subarray(0, line.length - 1)
    : line;
}

function jsonObject(line: Buffer, what: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(trimCr(line).toString("utf8"));
  } catch {
    throw new EnvelopeError(`invalid ${what}`);
  }
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new EnvelopeError(`invalid ${what}`);
  return value as Record<string, unknown>;
}
