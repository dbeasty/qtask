import { requireOptionalNativeModule, type EventSubscription } from 'expo-modules-core';

/**
 * The native half of offline mode (ios/QtaskNativeModule.swift): the device's KDB database
 * and the Bluetooth radio. Optional, because Expo Go, the web build and jest have no such
 * module; `nativeAvailable` is false there and the app stays an online client.
 */
type NativeModule = {
  coreVersion: string;
  storeOpen(): Promise<string>;
  storeScan(coll: string): Promise<string>;
  storeGet(coll: string, key: string): Promise<string>;
  storePut(coll: string, key: string, json: string): Promise<void>;
  storeDelete(coll: string, key: string): Promise<void>;
  storeApply(opsJson: string): Promise<void>;
  storeClose(): Promise<void>;
  deviceName(): string;
  randomBytes(count: number): string;
  bleCommand(json: string): void;
  bleReset(): void;
  addListener(event: 'onBle', cb: (e: { msg: string }) => void): EventSubscription;
};

const native = requireOptionalNativeModule<NativeModule>('QtaskNative');

export const nativeAvailable = native != null;

function need(): NativeModule {
  if (!native) throw new Error('Offline mode needs the QTask app build (not Expo Go)');
  return native;
}

export type StoreOp =
  | { op: 'put'; c: string; k: string; doc: unknown }
  | { op: 'del'; c: string; k: string };

/** The device's KDB database: JSON documents by collection and key. */
export const kdb = {
  open: () => need().storeOpen(),
  async scan<T = Record<string, unknown>>(coll: string): Promise<T[]> {
    return JSON.parse(await need().storeScan(coll)) as T[];
  },
  async get<T = Record<string, unknown>>(coll: string, key: string): Promise<T | null> {
    const s = await need().storeGet(coll, key);
    return s ? (JSON.parse(s) as T) : null;
  },
  put: (coll: string, key: string, doc: unknown) => need().storePut(coll, key, JSON.stringify(doc)),
  delete: (coll: string, key: string) => need().storeDelete(coll, key),
  apply: (ops: StoreOp[]) => (ops.length ? need().storeApply(JSON.stringify(ops)) : Promise.resolve()),
  close: () => need().storeClose(),
};

export function deviceName(): string {
  return native?.deviceName() ?? 'iPhone';
}

/** Secure random bytes from the platform, base64. */
export function nativeRandomBase64(count: number): string {
  return need().randomBytes(count);
}

/**
 * The Bluetooth bridge: commands go to CoreBluetoothRadio, events come back. The message
 * vocabulary is src/sync/ble/bridge.ts's; BridgeRadio is attached to these two functions.
 */
export const bleBridge = {
  send(msg: Record<string, unknown>): void {
    need().bleCommand(JSON.stringify(msg));
  },
  onMessage(cb: (msg: Record<string, unknown>) => void): () => void {
    if (!native) return () => {};
    const sub = native.addListener('onBle', (e) => {
      try {
        cb(JSON.parse(e.msg) as Record<string, unknown>);
      } catch {
        /* a malformed event is dropped, as the Mac bridge drops a bad line */
      }
    });
    return () => sub.remove();
  },
  reset(): void {
    native?.bleReset();
  },
};
