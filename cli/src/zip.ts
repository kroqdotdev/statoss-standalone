import { crc32, deflateRawSync } from "node:zlib";

/**
 * Writes zip archives as artifact bundles need them: each entry deflated,
 * or stored when deflating does not make it smaller; names in UTF-8; no
 * zip64. Every entry gets the same time (1 January 1980), so the same
 * files make the same bytes, and a bundle already uploaded is known by its
 * checksum.
 */

export class ZipLimitError extends Error {}

export interface ZipEntry {
  name: string;
  /** What it unpacks to. */
  size: number;
  crc: number;
  method: 0 | 8;
  /** The bytes as stored. */
  packed: Buffer;
}

const LOCAL = 0x04034b50;
const CENTRAL = 0x02014b50;
const END = 0x06054b50;
const UTF8 = 0x0800;
const DOS_DATE = (0 << 9) | (1 << 5) | 1;
const MAX32 = 0xffffffff;

export function packEntry(name: string, data: Buffer): ZipEntry {
  if (data.length >= MAX32) throw new ZipLimitError(`${name} is too large`);
  const deflated = deflateRawSync(data);
  const store = deflated.length >= data.length;
  return {
    name,
    size: data.length,
    crc: crc32(data) >>> 0,
    method: store ? 0 : 8,
    packed: store ? data : deflated,
  };
}

/** What an entry adds to an archive: its local header, bytes and directory record. */
export function entryBytes(entry: ZipEntry): number {
  const name = Buffer.byteLength(entry.name);
  return 30 + name + entry.packed.length + 46 + name;
}

export const END_BYTES = 22;

export function writeZip(entries: ZipEntry[]): Buffer {
  if (entries.length > 0xffff) throw new ZipLimitError("too many entries");
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, "utf8");
    const local = Buffer.alloc(30);
    local.writeUInt32LE(LOCAL, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(UTF8, 6);
    local.writeUInt16LE(e.method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(e.crc, 14);
    local.writeUInt32LE(e.packed.length, 18);
    local.writeUInt32LE(e.size, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(CENTRAL, 0);
    record.writeUInt16LE(20, 4);
    record.writeUInt16LE(20, 6);
    record.writeUInt16LE(UTF8, 8);
    record.writeUInt16LE(e.method, 10);
    record.writeUInt16LE(0, 12);
    record.writeUInt16LE(DOS_DATE, 14);
    record.writeUInt32LE(e.crc, 16);
    record.writeUInt32LE(e.packed.length, 20);
    record.writeUInt32LE(e.size, 24);
    record.writeUInt16LE(name.length, 28);
    // Extra field, comment, disk, attributes: none.
    record.writeUInt32LE(offset, 42);
    parts.push(local, name, e.packed);
    central.push(record, name);
    offset += local.length + name.length + e.packed.length;
    if (offset >= MAX32) throw new ZipLimitError("the archive is too large");
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(END_BYTES);
  end.writeUInt32LE(END, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, directory, end]);
}
