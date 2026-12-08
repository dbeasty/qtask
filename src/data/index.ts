/**
 * Backend selection and the process-wide store handle.
 *
 * `DATA_MONGO` and `DATA_KDB` are mutually exclusive deployment flags, resolved once
 * at first use in the same shape as `resolveMailProvider`. Mongo is the default, so
 * a deployment that sets neither keeps working exactly as it did.
 *
 * `DATA_SHADOW_WRITES` layers on top: the resolved backend still answers every read
 * and owns every result, while the *other* backend receives a mirrored copy of each
 * write. See shadow/store.ts for why that is worth doing and what it deliberately
 * does not do.
 */

import { createLogger } from '../utils/logger.js';
import { isLocalMode } from '../local/config.js';
import type { CollectionName, Collection, DataStore, Doc } from './types.js';

const log = createLogger('data');

export type DataBackend = 'mongo' | 'kdb';

/**
 * Resolves the backend from the deployment flags. Setting both is a configuration
 * error rather than a precedence puzzle: with two stores wired up, silently picking
 * one means half a deployment could read from the other.
 */
export function resolveDataBackend(env: NodeJS.ProcessEnv = process.env): DataBackend {
  const local = isLocalMode(env);
  const wantsMongo = env.DATA_MONGO === 'true';
  // A local-mode device has no database server to run Mongo against: its store is the
  // embedded KDB child the app supervises.
  if (local && wantsMongo) {
    throw new Error('QTASK_LOCAL uses the embedded KDB store and cannot be combined with DATA_MONGO');
  }
  const wantsKdb = env.DATA_KDB === 'true' || local;

  if (wantsMongo && wantsKdb) {
    throw new Error('DATA_MONGO and DATA_KDB are mutually exclusive — set exactly one');
  }
  if (wantsKdb) return 'kdb';
  return 'mongo';
}

let store: DataStore | undefined;

/** The active store. Created on first use, so the flags are read after dotenv has run. */
export function getDataStore(): DataStore {
  if (!store) throw new Error('Data store is not connected — call connectData() first');
  return store;
}

/**
 * Whether writes are mirrored to the other backend. Off unless explicitly enabled —
 * a deployment that has not opted in pays nothing for this existing.
 */
export function shadowWritesEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.DATA_SHADOW_WRITES === 'true';
}

/**
 * Whether reads are also asked of the shadow and compared.
 *
 * Requires shadow writes: without them the shadow holds no data, so every single
 * read would "diverge" and the signal would be worthless. Rather than silently
 * enabling writes or silently ignoring the flag, this is a startup error — an
 * operator who asked for read comparison and got neither deserves to be told.
 */
export function shadowReadsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const wantsReads = env.DATA_SHADOW_READS === 'true';
  if (wantsReads && !shadowWritesEnabled(env)) {
    throw new Error(
      'DATA_SHADOW_READS requires DATA_SHADOW_WRITES — without mirrored writes the ' +
        'shadow holds no data and every read would diverge'
    );
  }
  return wantsReads;
}

/**
 * Fraction of reads to compare, 0..1. Comparing every read doubles read work, and
 * on a backend that scans rather than indexes that is the dominant cost — so a bake
 * under real traffic will usually want this well below 1. Defaults to comparing
 * everything, because a bake that silently sampled 1% would look far cleaner than
 * the evidence supports.
 */
export function shadowReadSampleRate(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.DATA_SHADOW_READ_SAMPLE;
  if (raw === undefined || raw === '') return 1;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
    throw new Error(`DATA_SHADOW_READ_SAMPLE must be a number between 0 and 1, got "${raw}"`);
  }
  return parsed;
}

/** Whether this process is the sync hub (cloud peer). Read lazily, like the other flags. */
function hubSyncEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.QTASK_SYNC_HUB === 'true';
}

export async function connectData(): Promise<DataStore> {
  if (store) return store;
  let connected = await connectBackends();
  if (hubSyncEnabled()) {
    // The cloud hub is a sync peer: wrap the store so every service write is tracked.
    // Off unless QTASK_SYNC_HUB=true, so a deployment that has not opted in is unchanged.
    const { installHubSync, initHubSync } = await import('../sync/runtime.js');
    connected = await installHubSync(connected);
    store = connected;
    await initHubSync();
  } else if (isLocalMode()) {
    // A device: wrap the store for change tracking and open its sync records, so paired
    // devices and the cloud can sync with it (src/local/sync.ts). QTASK_LOCAL_SYNC=0 opts out.
    const { installLocalSync, localSyncEnabled } = await import('../local/sync.js');
    if (localSyncEnabled()) {
      const { resolveDataDir } = await import('../local/config.js');
      connected = await installLocalSync(connected, resolveDataDir());
    }
  }
  store = connected;
  return store;
}

async function connectBackends(): Promise<DataStore> {
  const backend = resolveDataBackend();
  const primary = await createStore(backend);

  if (!shadowWritesEnabled()) {
    await primary.connect();
    return primary;
  }

  const shadowBackend: DataBackend = backend === 'mongo' ? 'kdb' : 'mongo';
  const compareReads = shadowReadsEnabled();
  const { ShadowDataStore, ShadowUnavailableError } = await import('./shadow/store.js');
  const shadowed = new ShadowDataStore(primary, await createStore(shadowBackend), {
    compareReads,
    readSampleRate: shadowReadSampleRate(),
  });

  try {
    await shadowed.connect();
    log.info('shadow writes enabled', {
      primary: backend,
      shadow: shadowBackend,
      compareReads,
      readSampleRate: compareReads ? shadowReadSampleRate() : undefined,
    });
    return shadowed;
  } catch (error) {
    if (!(error instanceof ShadowUnavailableError)) throw error;
    // The primary is already open at this point, and the whole premise is that the
    // request path does not depend on the shadow. Refusing to start because the
    // backend being *evaluated* is down would invert that.
    log.error('continuing on the primary alone; shadow writes are off', {
      primary: backend,
      shadow: shadowBackend,
    });
    return primary;
  }
}

export async function disconnectData(): Promise<void> {
  if (!store) return;
  if (isLocalMode()) {
    const { closeLocalSync } = await import('../local/sync.js');
    await closeLocalSync();
  }
  if (hubSyncEnabled()) {
    const { flushHubSync, setHubEngine } = await import('../sync/runtime.js');
    await flushHubSync();
    setHubEngine(undefined);
  }
  await store.disconnect();
  store = undefined;
}

/** The KDB store's memory-refusal counters, once it is loaded (primary or shadow). */
let kdbRefusals: (() => Record<string, number>) | undefined;

async function createStore(backend: DataBackend): Promise<DataStore> {
  if (backend === 'kdb') {
    const { KdbDataStore, kdbRefusalStats } = await import('./kdb/store.js');
    kdbRefusals = kdbRefusalStats;
    return new KdbDataStore();
  }
  const { MongoDataStore } = await import('./mongo/store.js');
  return new MongoDataStore();
}

/**
 * What the data layer is doing right now, for /health.
 *
 * Stage 2 exists to measure the candidate backend under real write traffic, and a
 * measurement nobody can see is not one. `failed` and `dropped` are the numbers that
 * decide whether the migration advances: failures mean the shadow cannot keep up
 * semantically, drops mean it cannot keep up at all.
 */
export function getDataHealth(): Record<string, unknown> {
  if (!store) return { backend: 'disconnected' };
  // Reads kdb-service refused for want of memory (B5): non-zero `busyGaveUp` or `resourceExhausted`
  // means requests failed, and `--memory-budget-mb` is too small for the data.
  const kdb = kdbRefusals ? { kdbRefusals: kdbRefusals() } : {};
  const shadowed = store as Partial<{
    shadowBackend: 'mongo' | 'kdb';
    stats: () => Record<string, unknown>;
    readStats: () => Record<string, unknown> | undefined;
  }>;
  if (typeof shadowed.stats !== 'function') {
    return { backend: store.backend, shadowWrites: false, ...kdb };
  }
  const readStats = shadowed.readStats?.();
  return {
    backend: store.backend,
    shadowWrites: true,
    shadowBackend: shadowed.shadowBackend,
    shadow: shadowed.stats(),
    shadowReads: readStats !== undefined,
    ...(readStats ? { reads: readStats } : {}),
    ...kdb,
  };
}

/** Shorthand for `getDataStore().collection(name)`, which is how services read. */
export function collection<T extends Doc = Doc>(name: CollectionName): Collection<T> {
  return getDataStore().collection<T>(name);
}

export type { Collection, CollectionName, DataStore, Doc } from './types.js';
export type { Filter, FindOptions, Sort, Update, UpdateOptions } from './types.js';
