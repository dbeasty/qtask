/**
 * `node:async_hooks` stub for Hermes (Metro only; jest uses the real module). Only
 * src/sync/ble/sim.ts imports it, to detect when the program is idle under virtual time.
 * With this stub the hook never fires, so `SimWorld` quiescing degrades to "two
 * setImmediate turns": fine for demos, not for the simulator's timing guarantees.
 */

export function createHook(_callbacks: Record<string, unknown>): { enable(): unknown; disable(): unknown } {
  const h = {
    enable: () => h,
    disable: () => h,
  };
  return h;
}

export class AsyncLocalStorage<T> {
  private store: T | undefined;
  getStore(): T | undefined {
    return this.store;
  }
  run<R>(store: T, fn: () => R): R {
    const prev = this.store;
    this.store = store;
    try {
      return fn();
    } finally {
      this.store = prev;
    }
  }
}

export default { createHook, AsyncLocalStorage };
