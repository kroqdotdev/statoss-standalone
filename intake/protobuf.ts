/**
 * Just enough of the protobuf wire format to read what OTLP sends
 * (protobuf.dev/programming-guides/encoding): varints, fixed 32 and 64 bit
 * values and length-delimited fields, every length checked against what
 * is left, and to write the two small messages intake answers with.
 * Groups (wire types 3 and 4) were never used by OTLP and are refused.
 */

export class ProtoError extends Error {}

export const WIRE = { varint: 0, fixed64: 1, bytes: 2, fixed32: 5 } as const;

const SEVEN = BigInt(7);

export class ProtoReader {
  readonly buf: Buffer;
  pos: number;
  readonly end: number;

  constructor(buf: Buffer, start = 0, end = buf.length) {
    this.buf = buf;
    this.pos = start;
    this.end = end;
  }

  get done(): boolean {
    return this.pos >= this.end;
  }

  /** The next field's number and wire type. */
  tag(): { field: number; wire: number } {
    const t = this.varint();
    const field = Math.floor(t / 8);
    if (field === 0) throw new ProtoError("field number 0");
    return { field, wire: t % 8 };
  }

  /**
   * A varint as a number. Values past 2^53 lose their low bits, which is
   * fine for lengths, tags, enums and counts; int64 values use varint64.
   */
  varint(): number {
    let result = 0;
    let scale = 1;
    for (let i = 0; i < 10; i++) {
      if (this.pos >= this.end) throw new ProtoError("varint past the end");
      const b = this.buf[this.pos++];
      result += (b & 0x7f) * scale;
      if (b < 0x80) return result;
      scale *= 128;
    }
    throw new ProtoError("varint too long");
  }

  /** A varint as an unsigned 64-bit BigInt. */
  varint64(): bigint {
    let result = BigInt(0);
    let shift = BigInt(0);
    for (let i = 0; i < 10; i++) {
      if (this.pos >= this.end) throw new ProtoError("varint past the end");
      const b = this.buf[this.pos++];
      result |= BigInt(b & 0x7f) << shift;
      if (b < 0x80) return BigInt.asUintN(64, result);
      shift += SEVEN;
    }
    throw new ProtoError("varint too long");
  }

  /** int64, as protobuf writes it: two's complement in a varint. */
  int64(): bigint {
    return BigInt.asIntN(64, this.varint64());
  }

  bool(): boolean {
    return this.varint() !== 0;
  }

  fixed64(): bigint {
    this.need(8);
    const v = this.buf.readBigUInt64LE(this.pos);
    this.pos += 8;
    return v;
  }

  fixed32(): number {
    this.need(4);
    const v = this.buf.readUInt32LE(this.pos);
    this.pos += 4;
    return v;
  }

  double(): number {
    this.need(8);
    const v = this.buf.readDoubleLE(this.pos);
    this.pos += 8;
    return v;
  }

  /** A length-delimited field's bounds, which the reader moves past. */
  span(): { start: number; end: number } {
    const length = this.varint();
    this.need(length);
    const start = this.pos;
    this.pos += length;
    return { start, end: this.pos };
  }

  bytes(): Buffer {
    const { start, end } = this.span();
    return this.buf.subarray(start, end);
  }

  string(): string {
    const { start, end } = this.span();
    return this.buf.toString("utf8", start, end);
  }

  /** A reader over an embedded message. */
  message(): ProtoReader {
    const { start, end } = this.span();
    return new ProtoReader(this.buf, start, end);
  }

  /** Steps over a field this reader does not want. */
  skip(wire: number): void {
    switch (wire) {
      case WIRE.varint:
        this.varint();
        return;
      case WIRE.fixed64:
        this.need(8);
        this.pos += 8;
        return;
      case WIRE.bytes:
        this.span();
        return;
      case WIRE.fixed32:
        this.need(4);
        this.pos += 4;
        return;
      default:
        throw new ProtoError(`wire type ${wire}`);
    }
  }

  /** Fails unless the field has the wire type its schema gives it. */
  expect(wire: number, want: number): void {
    if (wire !== want) throw new ProtoError(`wire type ${wire}, not ${want}`);
  }

  private need(n: number): void {
    if (n < 0 || this.pos + n > this.end)
      throw new ProtoError("field past the end");
  }
}

/** Writes messages; enough for a Status and an export response. */
export class ProtoWriter {
  private parts: Buffer[] = [];

  private varint(n: number): void {
    const bytes: number[] = [];
    let v = n;
    while (v >= 0x80) {
      bytes.push((v % 0x80) | 0x80);
      v = Math.floor(v / 0x80);
    }
    bytes.push(v);
    this.parts.push(Buffer.from(bytes));
  }

  private tag(field: number, wire: number): void {
    this.varint(field * 8 + wire);
  }

  /** A non-negative integer field, left out when 0 as proto3 does. */
  uint(field: number, n: number): this {
    if (n > 0) {
      this.tag(field, WIRE.varint);
      this.varint(n);
    }
    return this;
  }

  string(field: number, s: string): this {
    if (s) this.bytes(field, Buffer.from(s, "utf8"));
    return this;
  }

  bytes(field: number, b: Buffer): this {
    this.tag(field, WIRE.bytes);
    this.varint(b.length);
    this.parts.push(b);
    return this;
  }

  finish(): Buffer {
    return Buffer.concat(this.parts);
  }
}
