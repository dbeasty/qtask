/**
 * The device's database as the sync engine and the local API see it.
 *
 * Reads are served from the server's own in-memory store (src/data/memory), which speaks
 * the exact Mongo-subset query language the services use, so filters, sorts and updates
 * behave identically on the phone and on the server. Every write is also written through
 * to KDB on the device (modules/qtask-native, the Go core), and the whole store is loaded
 * back from KDB at start-up. A phone holds one person's tasks and the projects shared with
 * them: thousands of documents, which fits in memory comfortably.
 *
 * Writes reach KDB in order, batched: everything written in one tick goes in one native
 * call. `flush()` waits for what was queued so far (the sync layer calls it before telling
 * a peer about a change, the same rule the Mac's FileMetaPersistence follows).
 */

import { MemoryDataStore } from '@qtask/server/data/memory/store';
import type { CollectionName, DataStore, Doc } from '@qtask/server/data/types';
import { decodeValue, encodeValue } from '@qtask/server/sync/codec';
import { kdb, type StoreOp } from '../../modules/qtask-native';

/** Every collection the app keeps on the device (replicated or not). */
export const DEVICE_COLLECTIONS: readonly CollectionName[] = [
  'users',
  'projects',
  'tasks',
  'comments',
  'attachments',
  'stores',
  'storeLocations',
  'itemMemories',
  'activities',
  'conversations',
  'notifications',
  'appMeta',
];

type Backend = Pick<typeof kdb, 'scan' | 'apply'>;

export class PersistentStore {
  readonly store = new MemoryDataStore();
  private queue: StoreOp[] = [];
  private scheduled = false;
  private writing: Promise<void> = Promise.resolve();
  private lastError: Error | null = null;
  /** Native calls made, for diagnostics. */
  writes = 0;

  constructor(private readonly backend: Backend = kdb) {}

  /** Loads every collection from KDB, then starts writing changes through. */
  async load(): Promise<DataStore> {
    for (const name of DEVICE_COLLECTIONS) {
      const docs = await this.backend.scan<Record<string, unknown>>(name);
      const coll = this.memoryCollection(name);
      for (const raw of docs) {
        const doc = decodeValue(raw) as Doc;
        if (doc && typeof doc._id === 'string') coll.docs.set(doc._id, doc);
      }
      this.hook(name, coll);
    }
    return this.store;
  }

  /** Resolves when everything written so far is in KDB. Rejects if a write failed. */
  async flush(): Promise<void> {
    if (this.queue.length) this.drain();
    await this.writing;
    if (this.lastError) {
      const e = this.lastError;
      this.lastError = null;
      throw e;
    }
  }

  get pendingWrites(): number {
    return this.queue.length;
  }

  private memoryCollection(name: CollectionName): { docs: Map<string, Doc> } {
    return this.store.collection(name) as unknown as { docs: Map<string, Doc> };
  }

  /**
   * MemoryCollection keeps documents in a Map and replaces a document wholesale on every
   * write (`docs.set(id, next)`) and removes it with `docs.delete(id)`, never mutating a
   * stored document in place. Hooking those two calls sees every write.
   */
  private hook(name: CollectionName, coll: { docs: Map<string, Doc> }): void {
    const map = coll.docs;
    const set = map.set.bind(map);
    const del = map.delete.bind(map);
    map.set = (id: string, doc: Doc) => {
      set(id, doc);
      this.enqueue({ op: 'put', c: name, k: id, doc: encodeValue(doc) });
      return map;
    };
    map.delete = (id: string) => {
      const had = del(id);
      if (had) this.enqueue({ op: 'del', c: name, k: id });
      return had;
    };
  }

  private enqueue(op: StoreOp): void {
    this.queue.push(op);
    if (this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => this.drain());
  }

  private drain(): void {
    this.scheduled = false;
    if (!this.queue.length) return;
    const batch = this.queue;
    this.queue = [];
    this.writing = this.writing.then(async () => {
      try {
        await this.backend.apply(batch);
        this.writes += 1;
      } catch (e) {
        // Keep the error for the next flush; the in-memory state is still right, and the
        // next write of the same document repairs KDB.
        this.lastError = e as Error;
      }
    });
  }
}
