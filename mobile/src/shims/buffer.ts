/**
 * The `buffer` npm package (v6.0.3) plus the one encoding it lacks: 'base64url', which the
 * sync code uses for pairing secrets (ble/transport.ts, lan/transport.ts). Patched once,
 * on the package's own Buffer class, so every Buffer in the app (global or imported) has it.
 *
 * v6.0.3 already DECODES the URL-safe alphabet inside 'base64' (base64-js maps '-' and '_'),
 * it only rejects the encoding NAME. So: from/write/byteLength map the name to 'base64';
 * toString encodes base64 and translates the alphabet and strips padding, like Node.
 *
 * And one Hermes gap: typed arrays there ignore Symbol.species, so `buf.subarray()` returns a
 * plain Uint8Array without readUInt16BE, equals, toString(encoding)... Server code relies on it
 * being a Buffer (image parsing, record framing), so subarray puts the prototype back.
 */

import { Buffer } from 'buffer';

const PATCHED = Symbol.for('qtask.buffer.base64url');

type AnyFn = (...args: unknown[]) => unknown;

function isB64url(enc: unknown): boolean {
  return typeof enc === 'string' && enc.toLowerCase() === 'base64url';
}

function patch(B: typeof Buffer): void {
  const b = B as unknown as Record<string | symbol, unknown>;
  if (b[PATCHED]) return;
  b[PATCHED] = true;

  const plainSubarray = Uint8Array.prototype.subarray;
  (B.prototype as unknown as { subarray: AnyFn }).subarray = function patchedSubarray(this: Buffer, start?: unknown, end?: unknown) {
    return Object.setPrototypeOf(plainSubarray.call(this, start as number, end as number), B.prototype);
  };

  let nativeOk = false;
  try {
    nativeOk = B.from('-_8', 'base64url' as BufferEncoding).length === 2 && B.from([0xfb, 0xff]).toString('base64url' as BufferEncoding) === '-_8';
  } catch {
    nativeOk = false;
  }
  if (nativeOk) return;

  const from = B.from as unknown as AnyFn;
  (B as unknown as { from: AnyFn }).from = function patchedFrom(this: unknown, value: unknown, encOrOffset?: unknown, length?: unknown) {
    if (typeof value === 'string' && isB64url(encOrOffset)) return from.call(B, value, 'base64');
    return from.call(B, value, encOrOffset, length);
  };

  const byteLength = B.byteLength as unknown as AnyFn;
  (B as unknown as { byteLength: AnyFn }).byteLength = function patchedByteLength(s: unknown, enc?: unknown) {
    return byteLength.call(B, s, isB64url(enc) ? 'base64' : enc);
  };

  const isEncoding = B.isEncoding as unknown as AnyFn;
  (B as unknown as { isEncoding: AnyFn }).isEncoding = function patchedIsEncoding(enc: unknown) {
    return isB64url(enc) || (isEncoding.call(B, enc) as boolean);
  };

  const proto = B.prototype as unknown as { [k: string]: AnyFn };
  const toString = proto.toString as AnyFn;
  proto['toString'] = function patchedToString(this: Buffer, enc?: unknown, start?: unknown, end?: unknown) {
    if (isB64url(enc)) {
      const s = toString.call(this, 'base64', start, end) as string;
      return s.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    }
    return toString.call(this, enc, start, end);
  };

  const write = proto.write as AnyFn;
  proto.write = function patchedWrite(this: Buffer, ...args: unknown[]) {
    for (let i = 1; i < args.length; i++) if (isB64url(args[i])) args[i] = 'base64';
    return write.apply(this, args);
  };
}

patch(Buffer);

export { Buffer };
export default Buffer;
