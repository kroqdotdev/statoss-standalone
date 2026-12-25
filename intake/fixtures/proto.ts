/**
 * For the tests: protobuf written by hand, to build OTLP requests field by
 * field (and broken ones). `msg(field, ...parts)` nests.
 */

export type Part = Buffer;

export function varint(n: number | bigint): Buffer {
  let v = BigInt.asUintN(64, BigInt(n));
  const out: number[] = [];
  const x80 = BigInt(0x80);
  const x7f = BigInt(0x7f);
  const seven = BigInt(7);
  while (v >= x80) {
    out.push(Number(v & x7f) | 0x80);
    v >>= seven;
  }
  out.push(Number(v));
  return Buffer.from(out);
}

const tag = (field: number, wire: number) => varint(field * 8 + wire);

export const pb = {
  uint: (field: number, n: number | bigint) =>
    Buffer.concat([tag(field, 0), varint(n)]),
  fixed64: (field: number, n: bigint) => {
    const b = Buffer.alloc(8);
    b.writeBigUInt64LE(n);
    return Buffer.concat([tag(field, 1), b]);
  },
  double: (field: number, n: number) => {
    const b = Buffer.alloc(8);
    b.writeDoubleLE(n);
    return Buffer.concat([tag(field, 1), b]);
  },
  fixed32: (field: number, n: number) => {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(n);
    return Buffer.concat([tag(field, 5), b]);
  },
  bytes: (field: number, b: Buffer) =>
    Buffer.concat([tag(field, 2), varint(b.length), b]),
  string: (field: number, s: string) => pb.bytes(field, Buffer.from(s)),
  msg: (field: number, ...parts: Buffer[]) =>
    pb.bytes(field, Buffer.concat(parts)),
};

/** AnyValue and KeyValue. */
export const any = {
  str: (s: string) => pb.string(1, s),
  bool: (b: boolean) => pb.uint(2, b ? 1 : 0),
  int: (n: number | bigint) => pb.uint(3, n),
  double: (n: number) => pb.double(4, n),
  array: (...values: Buffer[]) => pb.msg(5, ...values.map((v) => pb.msg(1, v))),
  kvlist: (...kvs: Buffer[]) => pb.msg(6, ...kvs.map((kv) => pb.msg(1, kv))),
  bytes: (b: Buffer) => pb.bytes(7, b),
};

export const kv = (key: string, value: Buffer) =>
  Buffer.concat([pb.string(1, key), pb.msg(2, value)]);

/** An ExportLogsServiceRequest of one resource and one scope. */
export function request(
  resource: Buffer[],
  records: Buffer[][],
  scope: Buffer[] = [],
): Buffer {
  return pb.msg(
    1,
    pb.msg(1, ...resource.map((r) => pb.msg(1, r))),
    pb.msg(2, pb.msg(1, ...scope), ...records.map((r) => pb.msg(2, ...r))),
  );
}
