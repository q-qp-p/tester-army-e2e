const TAG_ENVELOPE = 0xd8;
const TAG_ENVELOPE_VALUE = 0x18;
const BYTE_STRING_32 = 0x5a;
const INDEF_ARRAY = 0x9f;
const INDEF_MAP = 0xbf;
const STOP = 0xff;
const FALSE = 0xf4;
const TRUE = 0xf5;
const NULL = 0xf6;
const FLOAT64 = 0xfb;

const INITIAL_BUFFER_SIZE = 4096;

export interface CborMessage {
  readonly id: number;
  readonly method: string;
  readonly params: unknown;
  readonly sessionId?: string;
}

class Writer {
  private buf = Buffer.allocUnsafe(INITIAL_BUFFER_SIZE);
  private pos = 0;

  private grow(need: number): void {
    if (this.pos + need <= this.buf.length) return;
    let size = this.buf.length;
    while (size < this.pos + need) size *= 2;
    const next = Buffer.allocUnsafe(size);
    this.buf.copy(next, 0, 0, this.pos);
    this.buf = next;
  }

  byte(value: number): void {
    this.grow(1);
    this.buf[this.pos++] = value;
  }

  reserveEnvelope(): number {
    this.grow(7);
    const start = this.pos;
    this.buf[this.pos++] = TAG_ENVELOPE;
    this.buf[this.pos++] = TAG_ENVELOPE_VALUE;
    this.buf[this.pos++] = BYTE_STRING_32;
    this.pos += 4;
    return start;
  }

  finishEnvelope(start: number): void {
    this.buf.writeUInt32BE(this.pos - (start + 7), start + 3);
  }

  uint(major: number, value: number): void {
    const prefix = major << 5;
    if (value < 24) {
      this.byte(prefix | value);
      return;
    }
    if (value <= 0xff) {
      this.grow(2);
      this.buf[this.pos++] = prefix | 24;
      this.buf[this.pos++] = value;
      return;
    }
    if (value <= 0xffff) {
      this.grow(3);
      this.buf[this.pos++] = prefix | 25;
      this.buf.writeUInt16BE(value, this.pos);
      this.pos += 2;
      return;
    }
    if (value <= 0xffffffff) {
      this.grow(5);
      this.buf[this.pos++] = prefix | 26;
      this.buf.writeUInt32BE(value, this.pos);
      this.pos += 4;
      return;
    }
    this.grow(9);
    this.buf[this.pos++] = prefix | 27;
    this.buf.writeBigUInt64BE(BigInt(value), this.pos);
    this.pos += 8;
  }

  float64(value: number): void {
    this.grow(9);
    this.buf[this.pos++] = FLOAT64;
    this.buf.writeDoubleBE(value, this.pos);
    this.pos += 8;
  }

  string(value: string): void {
    const len = value.length;
    let ascii = true;
    for (let i = 0; i < len; i += 1) {
      if (value.charCodeAt(i) > 0x7f) {
        ascii = false;
        break;
      }
    }
    if (ascii) {
      this.uint(3, len);
      this.grow(len);
      this.buf.write(value, this.pos, len, 'latin1');
      this.pos += len;
      return;
    }
    const bytes = len * 2;
    this.uint(2, bytes);
    this.grow(bytes);
    this.buf.write(value, this.pos, bytes, 'utf16le');
    this.pos += bytes;
  }

  value(input: unknown): void {
    if (input === null) {
      this.byte(NULL);
      return;
    }
    const kind = typeof input;
    if (kind === 'string') {
      this.string(input as string);
      return;
    }
    if (kind === 'number') {
      const n = input as number;
      if (!Number.isFinite(n)) {
        this.byte(NULL);
        return;
      }
      if (Number.isInteger(n)) {
        if (n === 0) {
          this.byte(0);
          return;
        }
        if (n > 0 && n <= 0x7fffffff) {
          this.uint(0, n);
          return;
        }
        if (n < 0 && n >= -0x80000000) {
          this.uint(1, -1 - n);
          return;
        }
      }
      this.float64(n);
      return;
    }
    if (kind === 'boolean') {
      this.byte(input ? TRUE : FALSE);
      return;
    }
    if (kind === 'bigint') throw new TypeError('Do not know how to serialize a BigInt');
    if (kind !== 'object') {
      this.byte(NULL);
      return;
    }
    if (Array.isArray(input)) {
      const start = this.reserveEnvelope();
      this.byte(INDEF_ARRAY);
      for (let i = 0; i < input.length; i += 1) {
        const item: unknown = input[i];
        if (item === undefined || typeof item === 'function' || typeof item === 'symbol') this.byte(NULL);
        else this.value(item);
      }
      this.byte(STOP);
      this.finishEnvelope(start);
      return;
    }
    const record = input as Record<string, unknown>;
    const start = this.reserveEnvelope();
    this.byte(INDEF_MAP);
    for (const key of Object.keys(record)) {
      const entry = record[key];
      if (entry === undefined || typeof entry === 'function' || typeof entry === 'symbol') continue;
      this.string(key);
      this.value(entry);
    }
    this.byte(STOP);
    this.finishEnvelope(start);
  }

  finish(): Buffer {
    return this.buf.subarray(0, this.pos);
  }
}

export function encodeCborMessage(message: CborMessage): Buffer {
  const writer = new Writer();
  const outer = writer.reserveEnvelope();
  writer.byte(INDEF_MAP);
  writer.string('id');
  writer.uint(0, message.id);
  writer.string('method');
  writer.string(message.method);
  if (message.sessionId !== undefined && message.sessionId !== '') {
    writer.string('sessionId');
    writer.string(message.sessionId);
  }
  writer.string('params');
  writer.value(message.params ?? {});
  writer.byte(STOP);
  writer.finishEnvelope(outer);
  return writer.finish();
}

export function cborEnvelopeSize(buffer: Buffer, offset = 0): number | undefined {
  if (buffer.length - offset < 7) return undefined;
  if (buffer[offset] !== TAG_ENVELOPE || buffer[offset + 1] !== TAG_ENVELOPE_VALUE || buffer[offset + 2] !== BYTE_STRING_32) {
    throw new Error(`invalid CBOR envelope header: 0x${buffer.subarray(offset, offset + 3).toString('hex')}`);
  }
  return 7 + buffer.readUInt32BE(offset + 3);
}

class Reader {
  pos: number;

  constructor(
    private readonly buf: Buffer,
    start: number,
    private readonly end: number,
  ) {
    this.pos = start;
  }

  private need(count: number): void {
    if (this.pos + count > this.end) throw new Error('truncated CBOR payload');
  }

  private readArg(info: number): number {
    if (info < 24) return info;
    if (info === 24) {
      this.need(1);
      return this.buf[this.pos++]!;
    }
    if (info === 25) {
      this.need(2);
      const value = this.buf.readUInt16BE(this.pos);
      this.pos += 2;
      return value;
    }
    if (info === 26) {
      this.need(4);
      const value = this.buf.readUInt32BE(this.pos);
      this.pos += 4;
      return value;
    }
    if (info === 27) {
      this.need(8);
      const value = Number(this.buf.readBigUInt64BE(this.pos));
      this.pos += 8;
      return value;
    }
    throw new Error(`unsupported CBOR additional info: ${info}`);
  }

  private readBytes(): Buffer {
    this.need(1);
    const initial = this.buf[this.pos++]!;
    if (initial >> 5 !== 2) throw new Error(`expected CBOR byte string, got major ${initial >> 5}`);
    const len = this.readArg(initial & 0x1f);
    this.need(len);
    const slice = this.buf.subarray(this.pos, this.pos + len);
    this.pos += len;
    return slice;
  }

  readValue(): unknown {
    this.need(1);
    const initial = this.buf[this.pos++]!;
    const major = initial >> 5;
    const info = initial & 0x1f;
    switch (major) {
      case 0:
        return this.readArg(info);
      case 1:
        return -1 - this.readArg(info);
      case 2: {
        const len = this.readArg(info);
        this.need(len);
        const text = this.buf.toString('utf16le', this.pos, this.pos + len);
        this.pos += len;
        return text;
      }
      case 3: {
        const len = this.readArg(info);
        this.need(len);
        const text = this.buf.toString('utf8', this.pos, this.pos + len);
        this.pos += len;
        return text;
      }
      case 4: {
        const out: unknown[] = [];
        if (info === 31) {
          while (this.pos < this.end && this.buf[this.pos] !== STOP) out.push(this.readValue());
          this.need(1);
          this.pos += 1;
        } else {
          const len = this.readArg(info);
          for (let i = 0; i < len; i += 1) out.push(this.readValue());
        }
        return out;
      }
      case 5: {
        const out: Record<string, unknown> = {};
        const set = (key: string, val: unknown): void => {
          if (key === '__proto__') Object.defineProperty(out, key, { value: val, enumerable: true, writable: true, configurable: true });
          else out[key] = val;
        };
        if (info === 31) {
          while (this.pos < this.end && this.buf[this.pos] !== STOP) {
            const key = String(this.readValue());
            set(key, this.readValue());
          }
          this.need(1);
          this.pos += 1;
        } else {
          const len = this.readArg(info);
          for (let i = 0; i < len; i += 1) {
            const key = String(this.readValue());
            set(key, this.readValue());
          }
        }
        return out;
      }
      case 6: {
        const tag = this.readArg(info);
        if (tag === 24) {
          const bytes = this.readBytes();
          return new Reader(bytes, 0, bytes.length).readValue();
        }
        if (tag === 22) return this.readBytes().toString('base64');
        return this.readValue();
      }
      case 7: {
        if (info === 20) return false;
        if (info === 21) return true;
        if (info === 22 || info === 23) return null;
        if (info === 26) {
          this.need(4);
          const value = this.buf.readFloatBE(this.pos);
          this.pos += 4;
          return value;
        }
        if (info === 27) {
          this.need(8);
          const value = this.buf.readDoubleBE(this.pos);
          this.pos += 8;
          return value;
        }
        throw new Error(`unsupported CBOR simple value: ${info}`);
      }
      default:
        throw new Error(`unexpected CBOR major type: ${major}`);
    }
  }
}

export function decodeCborMessage(buffer: Buffer, offset = 0, length = buffer.length - offset): unknown {
  return new Reader(buffer, offset, offset + length).readValue();
}
