/**
 * `node:zlib` for Hermes: raw DEFLATE (what src/sync/framing.ts uses) on fflate, plus
 * zlib-wrapped deflate for completeness. Callback forms complete on a microtask so
 * `util.promisify(deflateRaw)` behaves like Node (always asynchronous). There is no
 * thread pool: compression runs on the JS thread.
 *
 * Options honoured: `level` (0-9) for deflate; `maxOutputLength` for inflate, which
 * fails with RangeError code ERR_BUFFER_TOO_LARGE like Node. Inflate is streamed in
 * small input slices and aborts as soon as the limit is crossed, so a decompression
 * bomb never allocates much more than the limit.
 */

import { Buffer } from './buffer';
import { deflateSync as fDeflateRaw, Inflate, zlibSync, unzlibSync } from 'fflate';

export interface ZlibOptions {
  level?: number;
  maxOutputLength?: number;
  [k: string]: unknown;
}

type Callback = (err: Error | null, result?: Buffer) => void;
type Level = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;

const K_MAX_LENGTH = 2 ** 31 - 1;

function bytes(input: string | Uint8Array | ArrayBuffer): Uint8Array {
  if (typeof input === 'string') {
    const b = Buffer.from(input, 'utf8');
    return new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
  }
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  return new Uint8Array(input);
}

function toBuf(u: Uint8Array): Buffer {
  return Buffer.from(u.buffer, u.byteOffset, u.byteLength);
}

function level(o?: ZlibOptions): Level {
  const l = o?.level;
  if (l === undefined || l === -1) return 6;
  if (!Number.isInteger(l) || l < 0 || l > 9) throw new RangeError(`The value of "options.level" is out of range. Received ${l}`);
  return l as Level;
}

function tooLarge(max: number): RangeError {
  const e = new RangeError(`Cannot create a Buffer larger than ${max} bytes`) as RangeError & { code: string };
  e.code = 'ERR_BUFFER_TOO_LARGE';
  return e;
}

function zError(e: unknown): Error {
  const msg = (e as Error)?.message || 'invalid data';
  const err = new Error(msg === 'unexpected EOF' ? 'unexpected end of file' : msg) as Error & { code: string; errno: number };
  err.code = msg === 'unexpected EOF' ? 'Z_BUF_ERROR' : 'Z_DATA_ERROR';
  err.errno = msg === 'unexpected EOF' ? -5 : -3;
  return err;
}

export function deflateRawSync(input: string | Uint8Array | ArrayBuffer, options?: ZlibOptions): Buffer {
  return toBuf(fDeflateRaw(bytes(input), { level: level(options) }));
}

export function inflateRawSync(input: string | Uint8Array | ArrayBuffer, options?: ZlibOptions): Buffer {
  const max = options?.maxOutputLength ?? K_MAX_LENGTH;
  const src = bytes(input);
  const parts: Uint8Array[] = [];
  let total = 0;
  let overflow = false;
  let ended = false;
  const inf = new Inflate((chunk, final) => {
    total += chunk.length;
    if (total > max) overflow = true;
    else parts.push(chunk.slice());
    if (final) ended = true;
  });
  const SLICE = 512;
  try {
    if (src.length === 0) inf.push(src, true);
    for (let o = 0; o < src.length && !overflow; o += SLICE) {
      const end = Math.min(src.length, o + SLICE);
      inf.push(src.subarray(o, end), end === src.length);
    }
  } catch (e) {
    if (overflow) throw tooLarge(max);
    throw zError(e);
  }
  if (overflow) throw tooLarge(max);
  if (!ended) throw zError(new Error('unexpected EOF'));
  return Buffer.concat(parts.map(toBuf), total);
}

export function deflateSync(input: string | Uint8Array | ArrayBuffer, options?: ZlibOptions): Buffer {
  return toBuf(zlibSync(bytes(input), { level: level(options) }));
}

export function inflateSync(input: string | Uint8Array | ArrayBuffer, options?: ZlibOptions): Buffer {
  let r: Uint8Array;
  try {
    r = unzlibSync(bytes(input));
  } catch (e) {
    throw zError(e);
  }
  if (options?.maxOutputLength !== undefined && r.length > options.maxOutputLength) throw tooLarge(options.maxOutputLength);
  return toBuf(r);
}

function async(fn: (i: string | Uint8Array | ArrayBuffer, o?: ZlibOptions) => Buffer) {
  return function (input: string | Uint8Array | ArrayBuffer, optsOrCb?: ZlibOptions | Callback, maybeCb?: Callback): void {
    const cb = (typeof optsOrCb === 'function' ? optsOrCb : maybeCb) as Callback | undefined;
    const opts = typeof optsOrCb === 'function' ? undefined : optsOrCb;
    if (typeof cb !== 'function') throw new TypeError('The "callback" argument must be of type function');
    let result: Buffer;
    try {
      result = fn(input, opts);
    } catch (e) {
      queueMicrotask(() => cb(e as Error));
      return;
    }
    queueMicrotask(() => cb(null, result));
  };
}

export const deflateRaw = async(deflateRawSync);
export const inflateRaw = async(inflateRawSync);
export const deflate = async(deflateSync);
export const inflate = async(inflateSync);

export const constants = { Z_NO_FLUSH: 0, Z_FINISH: 4, Z_OK: 0, Z_STREAM_END: 1, Z_DATA_ERROR: -3, Z_BUF_ERROR: -5 };

export default { deflateRaw, inflateRaw, deflateRawSync, inflateRawSync, deflate, inflate, deflateSync, inflateSync, constants };
