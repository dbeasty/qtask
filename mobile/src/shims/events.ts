/**
 * `node:events` for Hermes: the EventEmitter surface the sync code uses (BleTransport
 * extends it). Semantics follow Node: listeners run synchronously in registration order,
 * `emit('error')` with no listener throws, `once` removes itself before running.
 */

type Listener = (...args: any[]) => void; // eslint-disable-line @typescript-eslint/no-explicit-any
interface Entry {
  fn: Listener;
  once: boolean;
}

export class EventEmitter {
  static defaultMaxListeners = 10;
  #events = new Map<string | symbol, Entry[]>();
  #max = EventEmitter.defaultMaxListeners;

  #add(name: string | symbol, fn: Listener, once: boolean, prepend: boolean): this {
    if (typeof fn !== 'function') throw new TypeError('The "listener" argument must be of type function');
    if (this.#events.has('newListener') && name !== 'newListener') this.emit('newListener', name, fn);
    const list = this.#events.get(name) ?? [];
    if (prepend) list.unshift({ fn, once });
    else list.push({ fn, once });
    this.#events.set(name, list);
    return this;
  }

  on(name: string | symbol, fn: Listener): this {
    return this.#add(name, fn, false, false);
  }
  addListener(name: string | symbol, fn: Listener): this {
    return this.on(name, fn);
  }
  prependListener(name: string | symbol, fn: Listener): this {
    return this.#add(name, fn, false, true);
  }
  once(name: string | symbol, fn: Listener): this {
    return this.#add(name, fn, true, false);
  }
  prependOnceListener(name: string | symbol, fn: Listener): this {
    return this.#add(name, fn, true, true);
  }

  off(name: string | symbol, fn: Listener): this {
    const list = this.#events.get(name);
    if (!list) return this;
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i]!.fn === fn) {
        list.splice(i, 1);
        if (!list.length) this.#events.delete(name);
        if (this.#events.has('removeListener')) this.emit('removeListener', name, fn);
        break;
      }
    }
    return this;
  }
  removeListener(name: string | symbol, fn: Listener): this {
    return this.off(name, fn);
  }
  removeAllListeners(name?: string | symbol): this {
    if (name === undefined) this.#events.clear();
    else this.#events.delete(name);
    return this;
  }

  emit(name: string | symbol, ...args: unknown[]): boolean {
    const list = this.#events.get(name);
    if (!list || list.length === 0) {
      if (name === 'error') {
        const err = args[0];
        if (err instanceof Error) throw err;
        const e = new Error(`Unhandled error. (${String(err)})`) as Error & { context?: unknown };
        e.context = err;
        throw e;
      }
      return false;
    }
    for (const entry of [...list]) {
      if (entry.once) {
        const cur = this.#events.get(name);
        const i = cur ? cur.indexOf(entry) : -1;
        if (i >= 0) {
          cur!.splice(i, 1);
          if (!cur!.length) this.#events.delete(name);
        }
      }
      entry.fn.apply(this, args);
    }
    return true;
  }

  listeners(name: string | symbol): Listener[] {
    return (this.#events.get(name) ?? []).map((e) => e.fn);
  }
  rawListeners(name: string | symbol): Listener[] {
    return this.listeners(name);
  }
  listenerCount(name: string | symbol): number {
    return this.#events.get(name)?.length ?? 0;
  }
  eventNames(): Array<string | symbol> {
    return [...this.#events.keys()];
  }
  setMaxListeners(n: number): this {
    this.#max = n;
    return this;
  }
  getMaxListeners(): number {
    return this.#max;
  }
}

/** `events.once(emitter, name)`: resolves with the event's arguments, rejects on 'error'. */
export function once(emitter: EventEmitter, name: string | symbol): Promise<unknown[]> {
  return new Promise((resolve, reject) => {
    const onError = (e: unknown) => {
      emitter.off(name, onEvent);
      reject(e);
    };
    const onEvent = (...args: unknown[]) => {
      if (name !== 'error') emitter.off('error', onError);
      resolve(args);
    };
    emitter.once(name, onEvent);
    if (name !== 'error') emitter.once('error', onError);
  });
}

export default EventEmitter;
// CommonJS-style `require('events').EventEmitter` and `import EventEmitter from 'events'` both work.
(EventEmitter as unknown as Record<string, unknown>).EventEmitter = EventEmitter;
(EventEmitter as unknown as Record<string, unknown>).once = once;
