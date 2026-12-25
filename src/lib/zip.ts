import { inflateRawSync } from "node:zlib";

/**
 * Reads a zip archive held in memory, as sentry-cli writes artifact
 * bundles: its directory at once, each entry's bytes only when asked, so a
 * bundle's minified files are never unpacked. Stored or deflated, no
 * zip64, no encryption. An entry unpacks to its stated size at most.
 */

export class ZipError extends Error {}

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;

export interface ZipEntry {
  /** What it unpacks to, as the directory says. */
  size: number;
  read(): Buffer;
}

export function readZip(
  data: Buffer,
  maxEntries = 10_000,
): Map<string, ZipEntry> {
  // The end record sits in the last 22 bytes plus a comment of up to 64 KiB.
  let end = -1;
  for (let i = data.length - 22; i >= Math.max(0, data.length - 65_557); i--)
    if (data.readUInt32LE(i) === EOCD) {
      end = i;
      break;
    }
  if (end < 0) throw new ZipError("not a zip archive");
  const count = data.readUInt16LE(end + 10);
  const dirSize = data.readUInt32LE(end + 12);
  let at = data.readUInt32LE(end + 16);
  if (count > maxEntries) throw new ZipError("too many entries");
  if (at + dirSize > end) throw new ZipError("bad central directory");
  const out = new Map<string, ZipEntry>();
  for (let n = 0; n < count; n++) {
    if (at + 46 > data.length || data.readUInt32LE(at) !== CENTRAL)
      throw new ZipError("bad central directory entry");
    const flags = data.readUInt16LE(at + 8);
    const method = data.readUInt16LE(at + 10);
    const packed = data.readUInt32LE(at + 20);
    const size = data.readUInt32LE(at + 24);
    const nameLen = data.readUInt16LE(at + 28);
    const extraLen = data.readUInt16LE(at + 30);
    const commentLen = data.readUInt16LE(at + 32);
    const local = data.readUInt32LE(at + 42);
    const name = data.toString("utf8", at + 46, at + 46 + nameLen);
    at += 46 + nameLen + extraLen + commentLen;
    if (flags & 1) throw new ZipError("encrypted entry");
    if (packed === 0xffffffff || size === 0xffffffff)
      throw new ZipError("zip64 is not read");
    if (method !== 0 && method !== 8)
      throw new ZipError(`compression ${method} is not read`);
    if (name.endsWith("/")) continue;
    if (local + 30 > data.length || data.readUInt32LE(local) !== LOCAL)
      throw new ZipError("bad local header");
    const start =
      local +
      30 +
      data.readUInt16LE(local + 26) +
      data.readUInt16LE(local + 28);
    if (start + packed > data.length)
      throw new ZipError("entry runs past the end");
    out.set(name, {
      size,
      read() {
        const raw = data.subarray(start, start + packed);
        let body: Buffer;
        if (method === 0) body = Buffer.from(raw);
        else
          try {
            body = inflateRawSync(raw, { maxOutputLength: Math.max(1, size) });
          } catch (err) {
            // Past the stated size, or not deflate at all: a bad archive.
            throw new ZipError(
              err instanceof RangeError
                ? "entry size does not match"
                : "entry does not unpack",
            );
          }
        if (body.length !== size)
          throw new ZipError("entry size does not match");
        return body;
      },
    });
  }
  return out;
}
