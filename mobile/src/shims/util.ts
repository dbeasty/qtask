/** `node:util` for Hermes: promisify (with util.promisify.custom), inherits, TextEncoder/TextDecoder. */

const custom = Symbol.for('nodejs.util.promisify.custom');

type AnyFn = (...args: any[]) => any; // eslint-disable-line @typescript-eslint/no-explicit-any

export function promisify<T extends AnyFn>(fn: T): AnyFn {
  if (typeof fn !== 'function') throw new TypeError('The "original" argument must be of type function');
  const c = (fn as unknown as Record<symbol, unknown>)[custom];
  if (typeof c === 'function') return c as AnyFn;
  const wrapped = function (this: unknown, ...args: unknown[]) {
    return new Promise((resolve, reject) => {
      fn.call(this, ...args, (err: unknown, value: unknown) => (err ? reject(err) : resolve(value)));
    });
  };
  Object.setPrototypeOf(wrapped, Object.getPrototypeOf(fn));
  return wrapped;
}
promisify.custom = custom;

export function inherits(ctor: AnyFn, superCtor: AnyFn): void {
  Object.setPrototypeOf(ctor.prototype, superCtor.prototype);
  Object.setPrototypeOf(ctor, superCtor);
}

export function deprecate<T extends AnyFn>(fn: T): T {
  return fn;
}

export function inspect(v: unknown): string {
  try {
    return typeof v === 'string' ? v : JSON.stringify(v) ?? String(v);
  } catch {
    return String(v);
  }
}

export function format(...args: unknown[]): string {
  return args.map((a) => (typeof a === 'string' ? a : inspect(a))).join(' ');
}

export const TextEncoder = globalThis.TextEncoder;
export const TextDecoder = globalThis.TextDecoder;

export default { promisify, inherits, deprecate, inspect, format, TextEncoder, TextDecoder };
