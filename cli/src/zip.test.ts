import { randomBytes } from "node:crypto";
import { crc32 } from "node:zlib";
import { describe, expect, it } from "vitest";
import { readZip } from "@/lib/zip";
import { entryBytes, END_BYTES, packEntry, writeZip } from "./zip.ts";

describe("writing a zip", () => {
  const text = Buffer.from(JSON.stringify({ mappings: "AAAA;".repeat(2000) }));
  const noise = randomBytes(4096);

  it("writes what the server's reader reads back, deflated or stored", () => {
    const entries = [
      packEntry("files/_/_/app.js.map", text),
      packEntry("files/_/_/noise.bin", noise),
      packEntry("files/_/_/ünïcode.js.map", Buffer.from("{}")),
      packEntry("manifest.json", Buffer.from('{"files":{}}')),
    ];
    expect(entries.map((e) => e.method)).toEqual([8, 0, 0, 0]);
    const zip = writeZip(entries);
    expect(zip.length).toBe(
      entries.reduce((n, e) => n + entryBytes(e), 0) + END_BYTES,
    );
    const read = readZip(zip);
    expect([...read.keys()]).toEqual([
      "files/_/_/app.js.map",
      "files/_/_/noise.bin",
      "files/_/_/ünïcode.js.map",
      "manifest.json",
    ]);
    expect(read.get("files/_/_/app.js.map")!.read()).toEqual(text);
    expect(read.get("files/_/_/noise.bin")!.read()).toEqual(noise);
    expect(read.get("files/_/_/ünïcode.js.map")!.read().toString()).toBe("{}");
    expect(read.get("manifest.json")!.size).toBe(12);
    // The first local header carries the entry's CRC-32.
    expect(zip.readUInt32LE(0)).toBe(0x04034b50);
    expect(zip.readUInt32LE(14)).toBe(crc32(text) >>> 0);
  });

  it("makes the same bytes of the same files", () => {
    const one = writeZip([packEntry("a", text), packEntry("b", noise)]);
    const two = writeZip([packEntry("a", text), packEntry("b", noise)]);
    expect(one.equals(two)).toBe(true);
  });

  it("writes an empty archive", () => {
    const zip = writeZip([]);
    expect(zip.length).toBe(END_BYTES);
    expect(readZip(zip).size).toBe(0);
  });
});
