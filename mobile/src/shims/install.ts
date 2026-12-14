/**
 * Node-ish globals the shared sync code (../src) expects. Import this FIRST in the app
 * entry (index.ts), before anything that imports @qtask/server:
 *
 *   import './src/shims/install';
 *
 * Installs, each only when missing or incomplete:
 *   - globalThis.Buffer             the `buffer` package, with 'base64url' patched in (./buffer)
 *   - globalThis.process            { env: {}, pid, nextTick, ... } (meta.ts uses process.pid in temp names)
 *   - TextEncoder / TextDecoder     UTF-8 only (lan/rpc.ts builds one of each at module load)
 *   - crypto.getRandomValues        from expo-crypto
 *   - Timer `.unref()`              Hermes timers return numbers; client.ts, meta.ts, engine.ts,
 *                                   radio.ts and rpc.ts call `setTimeout(...).unref()`. Timers are
 *                                   wrapped in a small handle object (with unref/ref/hasRef/refresh
 *                                   and a numeric primitive value) and clearTimeout/clearInterval unwrap it.
 *   - performance.now, queueMicrotask, setImmediate  (fallbacks; RN normally has them)
 *
 * Idempotent: safe to import more than once.
 */

import { Buffer } from './buffer';

type G = Record<string | symbol, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const g = globalThis as unknown as G;

// --- Buffer -------------------------------------------------------------------------------------
// Unconditional: there is no Buffer on Hermes, and in jest we want the same implementation the
// phone runs (the shims' tests depend on it).
g.Buffer = Buffer;

// --- process ------------------------------------------------------------------------------------
if (!g.process) g.process = {};
const proc = g.process as G;
if (!proc.env) proc.env = {};
if (typeof proc.pid !== 'number') proc.pid = 1;
if (typeof proc.nextTick !== 'function') proc.nextTick = (fn: (...a: unknown[]) => void, ...args: unknown[]) => queueMicrotask(() => fn(...args));
if (typeof proc.platform !== 'string') proc.platform = 'ios';
if (!proc.versions) proc.versions = {};
if (typeof proc.cwd !== 'function') proc.cwd = () => '/';

// --- microtasks / immediates / performance ----------------------------------------------------
if (typeof g.queueMicrotask !== 'function') g.queueMicrotask = (fn: () => void) => void Promise.resolve().then(fn);
if (typeof g.setImmediate !== 'function') {
  g.setImmediate = (fn: (...a: unknown[]) => void, ...args: unknown[]) => g.setTimeout(fn, 0, ...args);
  g.clearImmediate = (h: unknown) => g.clearTimeout(h);
}
if (!g.performance) g.performance = {};
if (typeof g.performance.now !== 'function') {
  const t0 = Date.now();
  g.performance.now = () => Date.now() - t0;
}

// --- TextEncoder / TextDecoder (UTF-8) ------------------------------------------------------------
if (typeof g.TextEncoder !== 'function') {
  g.TextEncoder = class TextEncoder {
    readonly encoding = 'utf-8';
    encode(s = ''): Uint8Array {
      const b = Buffer.from(String(s), 'utf8');
      return new Uint8Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
    }
    encodeInto(s: string, dest: Uint8Array): { read: number; written: number } {
      const b = this.encode(s);
      const n = Math.min(b.length, dest.length);
      dest.set(b.subarray(0, n));
      return { read: s.length, written: n };
    }
  };
}
if (typeof g.TextDecoder !== 'function') {
  g.TextDecoder = class TextDecoder {
    readonly encoding: string;
    readonly fatal: boolean;
    constructor(label = 'utf-8', opts: { fatal?: boolean } = {}) {
      const l = label.toLowerCase();
      if (l !== 'utf-8' && l !== 'utf8') throw new RangeError(`TextDecoder: encoding "${label}" not supported`);
      this.encoding = 'utf-8';
      this.fatal = !!opts.fatal;
    }
    decode(input?: ArrayBuffer | ArrayBufferView): string {
      if (!input) return '';
      const b = ArrayBuffer.isView(input) ? Buffer.from(input.buffer, input.byteOffset, input.byteLength) : Buffer.from(input);
      const s = b.toString('utf8');
      if (this.fatal && s.includes('�') && !Buffer.from(s, 'utf8').equals(b)) throw new TypeError('The encoded data was not valid for encoding utf-8');
      return s;
    }
  };
}

// --- crypto.getRandomValues --------------------------------------------------------------------
if (!g.crypto) g.crypto = {};
if (typeof g.crypto.getRandomValues !== 'function') {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const expo = require('expo-crypto') as { getRandomValues?: <T extends ArrayBufferView>(a: T) => T };
    if (typeof expo.getRandomValues === 'function') g.crypto.getRandomValues = expo.getRandomValues;
  } catch {
    /* leave it missing: the crypto shim reports a clear error when it needs randomness */
  }
}

// --- timers with unref() ---------------------------------------------------------------------
const WRAPPED = Symbol.for('qtask.timers.wrapped');
if (!g[WRAPPED]) {
  g[WRAPPED] = true;
  const probe = g.setTimeout(() => undefined, 0);
  const native = typeof probe?.unref === 'function';
  g.clearTimeout(probe);
  if (!native) {
    const origSetTimeout = g.setTimeout;
    const origSetInterval = g.setInterval;
    const origClearTimeout = g.clearTimeout;
    const origClearInterval = g.clearInterval;
    const ID = '__qtaskTimerId';
    interface Handle {
      [ID]: unknown;
      unref(): Handle;
      ref(): Handle;
      hasRef(): boolean;
      refresh(): Handle;
      [Symbol.toPrimitive](): unknown;
    }
    const unwrap = (h: unknown) => (h && typeof h === 'object' && ID in (h as object) ? (h as Handle)[ID] : h);
    const make = (start: () => unknown, clear: (id: unknown) => void): Handle => {
      const h: Handle = {
        [ID]: start(),
        unref: () => h, // nothing keeps a phone app "alive"; unref is meaningless here
        ref: () => h,
        hasRef: () => true,
        refresh: () => {
          clear(h[ID]);
          h[ID] = start();
          return h;
        },
        [Symbol.toPrimitive]: () => h[ID],
      };
      return h;
    };
    g.setTimeout = (fn: (...a: unknown[]) => void, ms?: number, ...args: unknown[]) =>
      make(() => origSetTimeout(fn, ms, ...args), origClearTimeout);
    g.setInterval = (fn: (...a: unknown[]) => void, ms?: number, ...args: unknown[]) =>
      make(() => origSetInterval(fn, ms, ...args), origClearInterval);
    g.clearTimeout = (h: unknown) => origClearTimeout(unwrap(h));
    g.clearInterval = (h: unknown) => origClearInterval(unwrap(h));
  }
}

export { Buffer };
