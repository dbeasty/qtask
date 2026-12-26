/**
 * The sync engine: captures local changes, applies remote ones, and exchanges deltas
 * with a peer through any `SyncTransport`.
 *
 * One engine serves both directions. As a client it runs `syncWith(transport)`; as a
 * server it hands out `service(authorizer)`, which a hub route, a LAN listener or a
 * BLE tunnel calls with decoded requests. The hub is not special to the engine: it is
 * a peer whose authorizer is stricter.
 */

import { createHash } from 'node:crypto';
import { HybridClock, stampWall } from './clock.js';
import { decodeValue, encodeValue, hashEncoded } from './codec.js';
import { mergeRecords, type MergeOutcome } from './merge.js';
import { buildKeyed, captureKeyed, elemsToWire, elementValue, enrichKeyed, isKeyedArray, orderOf } from './keyed.js';
import { isLive, recKey, type DocRec, type FieldRec, type MetaStore } from './meta.js';
import { computeScope, isSyncedField, REPLICATED_COLLECTIONS } from './policy.js';
import { ALL_MARK, type SyncDataStore } from './tracker.js';
import {
  PROTOCOL_VERSION,
  type ConflictRecord,
  type HelloRequest,
  type HelloResponse,
  type PeerStatus,
  type PullRequest,
  type PullResponse,
  type PushRejection,
  type PushRequest,
  type PushResponse,
  type ReplicatedCollection,
  type SyncAuthorizer,
  type WireHeader,
  type SyncLogEntry,
  type SyncResult,
  type SyncStatus,
  type SyncTraffic,
  type SyncTransport,
  type WireDoc,
  type WireField,
} from './types.js';
import type { Doc } from '../data/types.js';
import { projectHintsFor, type TouchedDoc } from './derived.js';

/** Recomputes fields that are derived from other fields, after a merge changed them. */
export interface DerivedRecompute {
  recompute(
    store: SyncDataStore,
    touched: ReadonlyArray<TouchedDoc>
  ): Promise<void>;
}

export interface SyncEngineOptions {
  store: SyncDataStore;
  meta: MetaStore;
  role: 'hub' | 'device';
  derived?: DerivedRecompute;
  /** Called after remote documents were applied (e.g. to queue local embedding rebuilds). */
  afterApply?: (touched: ReadonlyArray<TouchedDoc>) => Promise<void>;
  /** Injectable for tests. */
  now?: () => number;
  batchSize?: number;
  /**
   * Merge keyed arrays (`materials`, `steps`) per element (default `true`). `false`
   * behaves exactly like an engine from before Phase 8a (one stamp per array); it
   * exists to test compatibility with such peers.
   */
  keyedArrays?: boolean;
}

const COLL_ORDER = new Map(REPLICATED_COLLECTIONS.map((name, index) => [name, index]));
const CHUNK = 500;

/** Identity and version vector of a record, without content. */
function toHeader(rec: DocRec): WireHeader {
  return { coll: rec.coll, id: rec.id, vv: rec.vv, ...(rec.del ? { del: rec.del } : {}) };
}

/**
 * Whether merging `header` into `local` could change anything. Equal or dominated
 * version vectors mean the local record already contains everything the sender has;
 * an unknown document, a newer counter from any node, or a delete we have not seen
 * means it might not. Conservative: a false positive only costs one document's bytes.
 */
export function headerNeeded(local: DocRec | undefined, header: WireHeader): boolean {
  if (!local) return true;
  if (header.del && !local.del) return true;
  for (const [node, counter] of Object.entries(header.vv)) {
    if (counter > (local.vv[node] ?? 0)) return true;
  }
  return false;
}
const MAX_ROUNDS = 5;
const LOG_LIMIT = 500;

function parseKey(key: string): { coll: ReplicatedCollection; id: string } {
  const index = key.indexOf(':');
  return { coll: key.slice(0, index) as ReplicatedCollection, id: key.slice(index + 1) };
}

/** A deterministic ObjectId-shaped id, so two peers logging the same conflict agree. */
function deterministicId(...parts: string[]): string {
  return createHash('sha1').update(parts.join('\u0000')).digest('hex').slice(0, 24);
}

export interface SyncWithOptions {
  /**
   * Exchange version vectors first and move only the documents the other side lacks.
   * Costs an extra round trip per batch, so it is for links where bandwidth is
   * scarcer than latency (LAN, Bluetooth) and for meshes where a document is
   * otherwise offered by several peers. Peers that do not understand it still work.
   */
  headersFirst?: boolean;
  /**
   * After pulling, tell the peer how far we got (`PullRequest.ack`), and with the last
   * push batch tell it how far it can consider itself pulled (`PushRequest.through`),
   * so neither side re-offers what the other already has. For fully trusted peers.
   */
  shareProgress?: boolean;
}

const emptyTraffic = (): SyncTraffic => ({ docsSent: 0, docsReceived: 0, headersSent: 0, headersReceived: 0, duplicates: 0 });

function addTraffic(into: SyncTraffic, from: Partial<SyncTraffic>): void {
  for (const k of Object.keys(from) as Array<keyof SyncTraffic>) into[k] += from[k] ?? 0;
}

/**
 * Documents some round is currently fetching (or that a peer has been told to push),
 * keyed `coll:id`. A second round that wants the same document waits for the first
 * instead of fetching it again; it never waits while holding entries of its own, so
 * two rounds cannot deadlock on each other.
 */
class InFlight {
  private readonly entries = new Map<string, { promise: Promise<void>; resolve: () => void; owner: string; timer?: ReturnType<typeof setTimeout> }>();

  has(key: string): boolean {
    return this.entries.has(key);
  }

  /** Claims the keys nobody holds and returns them; the rest are returned as `busy`. */
  claim(keys: string[], owner: string, timeoutMs?: number): { mine: string[]; busy: Promise<void>[]; busyKeys: string[] } {
    const mine: string[] = [];
    const busy: Promise<void>[] = [];
    const busyKeys: string[] = [];
    for (const key of keys) {
      const held = this.entries.get(key);
      if (held) {
        busy.push(held.promise);
        busyKeys.push(key);
        continue;
      }
      let resolve!: () => void;
      const promise = new Promise<void>((r) => (resolve = r));
      const entry: { promise: Promise<void>; resolve: () => void; owner: string; timer?: ReturnType<typeof setTimeout> } = { promise, resolve, owner };
      if (timeoutMs) {
        entry.timer = setTimeout(() => this.release([key]), timeoutMs);
        (entry.timer as { unref?: () => void }).unref?.();
      }
      this.entries.set(key, entry);
      mine.push(key);
    }
    return { mine, busy, busyKeys };
  }

  release(keys: Iterable<string>): void {
    for (const key of keys) {
      const entry = this.entries.get(key);
      if (!entry) continue;
      if (entry.timer) clearTimeout(entry.timer);
      this.entries.delete(key);
      entry.resolve();
    }
  }

  releaseOwner(owner: string): void {
    this.release([...this.entries].filter(([, e]) => e.owner === owner).map(([k]) => k));
  }

  /** Waits for the given keys (if held) to be released, at most `ms`. */
  async settle(keys: string[], ms: number): Promise<void> {
    const waits = keys.map((k) => this.entries.get(k)?.promise).filter((p): p is Promise<void> => !!p);
    if (waits.length === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled(waits),
      new Promise<void>((r) => {
        timer = setTimeout(r, ms);
        (timer as { unref?: () => void }).unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);
  }
}

/** How long a peer's promised push (an offer we answered) holds its documents. */
const OFFER_HOLD_MS = 15_000;

export class SyncEngine {
  readonly store: SyncDataStore;
  readonly meta: MetaStore;
  readonly role: 'hub' | 'device';
  readonly clock: HybridClock;
  private readonly derived?: DerivedRecompute;
  private readonly afterApply?: SyncEngineOptions['afterApply'];
  private readonly now: () => number;
  private readonly batchSize: number;
  private readonly keyedArrays: boolean;
  private readonly inflight = new InFlight();
  /** Totals since start, client and server side. */
  private readonly traffic: SyncTraffic = emptyTraffic();
  private readonly syncLog: SyncLogEntry[] = [];
  private touched = new Map<string, TouchedDoc>();
  private capturing: Promise<number> = Promise.resolve(0);

  constructor(options: SyncEngineOptions) {
    this.store = options.store;
    this.meta = options.meta;
    this.role = options.role;
    this.derived = options.derived;
    this.afterApply = options.afterApply;
    this.now = options.now ?? Date.now;
    this.batchSize = options.batchSize ?? CHUNK;
    this.keyedArrays = options.keyedArrays !== false;
    this.clock = new HybridClock(this.meta.nodeId, this.now, this.meta.clock || undefined);
  }

  get nodeId(): string {
    return this.meta.nodeId;
  }

  /**
   * Prepares the engine. On first run this baselines every existing replicated
   * document (so data created before sync was enabled, such as a local-mode
   * database, becomes replicable); on later runs it only repairs what a crash lost.
   */
  async init(): Promise<void> {
    // Data that existed before tracking began has no known edit time. On first run it
    // is stamped at the epoch, so any real edit made anywhere (a device's offline
    // change, a hub's own) outranks the baseline instead of being overwritten by it.
    const firstRun = this.meta.size === 0 && !this.meta.clock;
    await this.reconcile(undefined, firstRun ? 0 : undefined);
  }

  // --- change capture ---------------------------------------------------------------

  private get inner() {
    return this.store.inner;
  }

  /** Processes the dirty set. Serialised so concurrent callers never double-stamp. */
  capture(): Promise<number> {
    const run = this.capturing.then(() => this.captureNow());
    this.capturing = run.catch(() => 0);
    return run;
  }

  private async captureNow(): Promise<number> {
    const entries = this.meta.takeDirty();
    if (entries.length === 0) return 0;
    const wholeCollections = new Set<string>();
    const direct: Array<[string, number]> = [];
    for (const entry of entries) {
      if (entry[0].startsWith(`${ALL_MARK}:`)) wholeCollections.add(entry[0].slice(ALL_MARK.length + 1));
      else direct.push(entry);
    }
    let changed = 0;
    if (wholeCollections.size > 0) changed += await this.reconcile([...wholeCollections] as ReplicatedCollection[]);
    changed += await this.captureKeys(direct);
    return changed;
  }

  private async captureKeys(entries: Array<[string, number]>): Promise<number> {
    const byColl = new Map<ReplicatedCollection, string[]>();
    const when = new Map<string, number>();
    for (const [key, at] of entries) {
      const { coll, id } = parseKey(key);
      const list = byColl.get(coll) ?? [];
      list.push(id);
      byColl.set(coll, list);
      when.set(key, at);
    }
    const ordered = [...byColl.entries()].sort(
      (a, b) => (COLL_ORDER.get(a[0]) ?? 99) - (COLL_ORDER.get(b[0]) ?? 99)
    );
    let changed = 0;
    for (const [coll, ids] of ordered) {
      for (let i = 0; i < ids.length; i += this.batchSize) {
        const chunk = ids.slice(i, i + this.batchSize);
        const docs = await this.inner.collection(coll).find({ _id: { $in: chunk } });
        const byId = new Map(docs.map((doc) => [String(doc._id), doc]));
        for (const id of chunk) {
          if (this.captureDoc(coll, id, byId.get(id) ?? null, when.get(recKey(coll, id)))) changed += 1;
        }
      }
    }
    return changed;
  }

  /**
   * Compares one live document (or its absence) with its sync record and, when they
   * disagree, stamps the difference as a local edit. Synchronous: it only touches
   * memory, so a batch cannot interleave with another capture.
   */
  captureDoc(coll: ReplicatedCollection, id: string, doc: Doc | null, at?: number): boolean {
    const key = recKey(coll, id);
    const existing = this.meta.get(key);

    // Staged proposals (an agent's uncommitted creations) are drafts of one process,
    // not data: they replicate only once committed, when `staging` is unset.
    if (doc && doc.staging) doc = null;

    if (!doc) {
      if (!existing || !isLive(existing)) return false;
      const t = this.clock.tick(at);
      const node = this.nodeId;
      const c = (existing.vv[node] ?? 0) + 1;
      existing.vv[node] = c;
      existing.del = { t, c };
      existing.fields = {};
      existing.src = null;
      existing.ut = stampWall(t);
      this.commit(existing);
      return true;
    }

    // A tombstoned id stays deleted; a local write that raced a remote delete loses.
    if (existing?.del) return false;

    const rec: DocRec = existing ?? {
      coll,
      id,
      scope: '',
      fields: {},
      vv: {},
      seq: 0,
      src: null,
      ut: 0,
    };

    const encoded: Record<string, { v: unknown; h: number }> = {};
    for (const [name, value] of Object.entries(doc)) {
      if (value === undefined || !isSyncedField(coll, name)) continue;
      const v = encodeValue(value);
      encoded[name] = { v, h: hashEncoded(v) };
    }

    const changedFields: Array<[string, number, boolean]> = [];
    for (const [name, { v, h }] of Object.entries(encoded)) {
      const current = rec.fields[name];
      if (!current || current.x || current.h !== h) changedFields.push([name, h, false]);
      // A keyed array recorded before per-element merge: give it element records at its
      // own stamp (deterministic, so every upgraded peer derives the same ones).
      else if (!current.el && this.keyedArrays && isKeyedArray(coll, name)) enrichKeyed(current, v);
    }
    for (const [name, current] of Object.entries(rec.fields)) {
      if (!(name in encoded) && !current.x) changedFields.push([name, 0, true]);
    }

    const scope = computeScope(coll, id, doc, (c, i) => this.meta.get(recKey(c, i))?.scope);
    if (changedFields.length === 0 && existing && existing.scope === scope) return false;

    if (changedFields.length > 0) {
      const t = this.clock.tick(at);
      const node = this.nodeId;
      const c = (rec.vv[node] ?? 0) + 1;
      rec.vv[node] = c;
      for (const [name, h, removed] of changedFields) {
        const keyed = !removed && this.keyedArrays && isKeyedArray(coll, name) ? captureKeyed(rec.fields[name], encoded[name]!.v, h, t, c) : null;
        const next: FieldRec = keyed ?? (removed ? { t, c, h: 0, x: 1 } : { t, c, h });
        rec.fields[name] = next;
      }
      rec.ut = stampWall(t);
    }
    rec.scope = scope;
    rec.src = null;
    this.commit(rec);
    return changedFields.length > 0 || !existing;
  }

  private commit(rec: DocRec): void {
    this.meta.clock = this.clock.last();
    this.meta.commit(rec);
  }

  /**
   * Full verification scan: every document of the given collections against its
   * record, and every live record against the store. Used on startup and after a
   * write whose targets could not be known. O(documents).
   */
  async reconcile(only?: ReplicatedCollection[], at?: number): Promise<number> {
    const targets = only ?? REPLICATED_COLLECTIONS;
    let changed = 0;
    for (const coll of targets) {
      const docs = await this.inner.collection(coll).find({});
      const present = new Set<string>();
      for (const doc of docs) {
        const id = String(doc._id);
        present.add(id);
        if (this.captureDoc(coll, id, doc, at)) changed += 1;
      }
      for (const rec of [...this.meta.all()]) {
        if (rec.coll !== coll || !isLive(rec) || present.has(rec.id)) continue;
        if (this.captureDoc(coll, rec.id, null, at)) changed += 1;
      }
    }
    return changed;
  }

  // --- applying remote documents ----------------------------------------------------

  /**
   * Applies one incoming document. Idempotent: applying the same document again, or
   * one the local record already dominates, changes nothing and bumps no sequence.
   * `check` is the hub's authorization hook; it sees what the merge would change
   * before anything is written.
   */
  async applyRemote(
    wire: WireDoc,
    peerId: string,
    check?: (merge: MergeOutcome, existing: Doc | null) => Promise<string | null>,
    /** The stored document if the caller already fetched it (null: known absent). */
    prefetched?: Doc | null
  ): Promise<{ applied: boolean; conflicts: number; rejected?: string }> {
    const key = recKey(wire.coll, wire.id);
    if (this.meta.hasDirty(key)) await this.capture();

    for (const field of Object.values(wire.fields)) this.clock.observe(field.t);
    if (wire.del) this.clock.observe(wire.del.t);

    const local = this.meta.get(key);
    const merge = mergeRecords(local, wire, { keyedArrays: this.keyedArrays });
    if (!merge.changed && local) return { applied: false, conflicts: 0 };

    const coll = this.inner.collection(wire.coll);
    const current = prefetched !== undefined && !this.touchedSincePrefetch(key) ? prefetched : await coll.findById(wire.id);

    if (check) {
      const reason = await check(merge, current);
      if (reason) return { applied: false, conflicts: 0, rejected: reason };
    }

    const set: Doc = {};
    const unset: Record<string, 1> = {};
    let equalsRemote = merge.equalsRemote;
    for (const name of merge.takeRemote) {
      const field = wire.fields[name]!;
      const merged = merge.fields[name];
      if (merged?.el && !merged.x) {
        // A keyed array: the stored value is built from the merged element records,
        // taking each sub-field from the side whose write won.
        const plan = keyedPlan(merge, name, merged);
        const built = buildKeyed(plan, current ? encodeValue(current[name]) : undefined, field.v);
        const h = hashEncoded(built);
        // The value differs from what the kept field stamp names (a merge of both sides,
        // or an incoming whole array holding an element deleted here): that is a new
        // state, so it gets a stamp of its own for peers that compare only field stamps.
        if (plan.mixed || (!merge.arrays[name] && h !== hashEncoded(field.v))) {
          const t = this.clock.tick();
          const c = (merge.vv[this.nodeId] ?? 0) + 1;
          merge.vv[this.nodeId] = c;
          merge.fields[name] = { ...merged, t, c, h };
          equalsRemote = false;
        } else {
          merge.fields[name] = { ...merged, h };
        }
        set[name] = decodeValue(built);
        continue;
      }
      if (field.x) unset[name] = 1;
      else set[name] = decodeValue(field.v);
    }
    for (const name of merge.dropLocal) unset[name] = 1;

    let finalDoc: Doc | null = null;
    if (merge.deleted) {
      if (current) await coll.deleteOne({ _id: wire.id });
    } else if (!current) {
      try {
        finalDoc = await coll.create({ _id: wire.id, ...set });
      } catch (error) {
        // Only a concurrent create of the same id is recoverable (as an update); any
        // other failure, such as a schema violation, must not look like success.
        const raced = await coll.findById(wire.id);
        if (!raced) throw error;
        await coll.updateOne({ _id: wire.id }, { $set: set });
        finalDoc = await coll.findById(wire.id);
      }
    } else {
      const update: Doc = {};
      if (Object.keys(set).length > 0) update.$set = set;
      if (Object.keys(unset).length > 0) update.$unset = unset;
      if (Object.keys(update).length > 0) await coll.updateOne({ _id: wire.id }, update);
      finalDoc = { ...current, ...set };
      for (const name of Object.keys(unset)) delete finalDoc[name];
    }

    // Conflicts are recorded before the record moves, so a failure here retries the
    // whole document on the next sync instead of losing the loser silently.
    let conflictCount = 0;
    for (const conflict of merge.conflicts) {
      conflictCount += 1;
      if (conflict.element) {
        const { array, id, sub } = conflict.element;
        const localValue = current ? elementValue(encodeValue(current[array]), id, sub) : undefined;
        const remoteValue = elementValue(wire.fields[array]?.v, id, sub);
        const localSide = { t: conflict.localT, value: localValue };
        const remoteSide = { t: conflict.remoteT, value: remoteValue };
        await this.recordConflict(
          {
            coll: wire.coll,
            id: wire.id,
            field: conflict.field,
            kept: conflict.winner === 'remote' ? remoteSide : localSide,
            discarded: conflict.winner === 'remote' ? localSide : remoteSide,
          },
          finalDoc ?? current ?? {},
          peerId
        );
        continue;
      }
      const localField = local?.fields[conflict.field];
      const remoteField = wire.fields[conflict.field]!;
      const localValue = current ? encodeValue(current[conflict.field]) : undefined;
      const record: ConflictRecord =
        conflict.winner === 'remote'
          ? {
              coll: wire.coll,
              id: wire.id,
              field: conflict.field,
              kept: { t: remoteField.t, value: remoteField.v },
              discarded: { t: localField?.t ?? '', value: localValue },
            }
          : {
              coll: wire.coll,
              id: wire.id,
              field: conflict.field,
              kept: { t: localField?.t ?? '', value: localValue },
              discarded: { t: remoteField.t, value: remoteField.v },
            };
      await this.recordConflict(record, finalDoc ?? current ?? {}, peerId);
    }

    const rec: DocRec = {
      coll: wire.coll,
      id: wire.id,
      scope: wire.scope,
      fields: merge.fields,
      vv: merge.vv,
      del: merge.del,
      seq: 0,
      src: equalsRemote ? peerId : null,
      ut: Math.max(local?.ut ?? 0, ...Object.values(wire.fields).map((f) => stampWall(f.t)), wire.del ? stampWall(wire.del.t) : 0),
    };
    if (this.role === 'hub' && finalDoc) {
      rec.scope = computeScope(wire.coll, wire.id, finalDoc, (c, i) => this.meta.get(recKey(c, i))?.scope);
    }
    this.commit(rec);
    const hints = new Set([...projectHintsFor(wire.coll, wire.id, current), ...projectHintsFor(wire.coll, wire.id, finalDoc)]);
    const created = (!current && !!finalDoc) || this.touched.get(key)?.created;
    this.touched.set(key, { coll: wire.coll, id: wire.id, projectHints: [...hints], ...(created ? { created: true } : {}) });
    return { applied: true, conflicts: conflictCount };
  }

  private async recordConflict(conflict: ConflictRecord, doc: Doc, peerId: string): Promise<void> {
    this.pushLog({ at: new Date(this.now()).toISOString(), kind: 'conflict', peerId, conflict });
    const taskId = conflict.coll === 'tasks' ? conflict.id : String(doc.taskId ?? conflict.id);
    const userId = String(doc.userId ?? 'system');
    try {
      await this.store.collection('activities').create({
        _id: deterministicId('conflict', conflict.coll, conflict.id, conflict.field, conflict.kept.t, conflict.discarded.t),
        taskId,
        userId,
        action: 'sync_conflict',
        source: 'system',
        details: {
          collection: conflict.coll,
          documentId: conflict.id,
          field: conflict.field,
          kept: conflict.kept,
          discarded: conflict.discarded,
        },
      });
    } catch {
      // Already logged by another peer (same deterministic id): nothing more to do.
    }
  }

  private pushLog(entry: SyncLogEntry): void {
    this.syncLog.push(entry);
    if (this.syncLog.length > LOG_LIMIT) this.syncLog.splice(0, this.syncLog.length - LOG_LIMIT);
  }

  /** Recent conflicts, rejections and syncs, newest last. */
  log(): readonly SyncLogEntry[] {
    return this.syncLog;
  }

  private deferredTimer?: NodeJS.Timeout;

  /**
   * A multi-batch push defers derived recomputation to its last batch. If that batch
   * never arrives (the peer dropped), this flushes after a grace period so documents
   * are not left with stale derived fields.
   */
  private scheduleDeferredFinish(): void {
    if (this.deferredTimer) clearTimeout(this.deferredTimer);
    this.deferredTimer = setTimeout(() => {
      this.deferredTimer = undefined;
      void this.finishApply().catch(() => undefined);
    }, 10_000);
    this.deferredTimer.unref();
  }

  private async finishApply(): Promise<void> {
    if (this.deferredTimer) {
      clearTimeout(this.deferredTimer);
      this.deferredTimer = undefined;
    }
    if (this.touched.size === 0) return;
    const touched = [...this.touched.values()];
    this.touched = new Map();
    if (this.derived) await this.derived.recompute(this.store, touched);
    if (this.afterApply) await this.afterApply(touched);
    // Derived writes and conflict activities went through the tracked store; fold
    // them into the records now so they are part of this round.
    await this.capture();
  }

  // --- building outgoing documents --------------------------------------------------

  private async toWire(recs: DocRec[]): Promise<WireDoc[]> {
    const out: WireDoc[] = [];
    const byColl = new Map<ReplicatedCollection, DocRec[]>();
    for (const rec of recs) {
      const list = byColl.get(rec.coll) ?? [];
      list.push(rec);
      byColl.set(rec.coll, list);
    }
    for (const [coll, list] of byColl) {
      const live = list.filter(isLive);
      const docs = new Map<string, Doc>();
      for (let i = 0; i < live.length; i += this.batchSize) {
        const chunk = live.slice(i, i + this.batchSize);
        const found = await this.inner.collection(coll).find({ _id: { $in: chunk.map((r) => r.id) } });
        for (const doc of found) docs.set(String(doc._id), doc);
      }
      for (const rec of list) {
        const fields: Record<string, WireField> = {};
        if (isLive(rec)) {
          const doc = docs.get(rec.id);
          if (!doc) continue; // deleted since capture; the next capture tombstones it
          for (const [name, f] of Object.entries(rec.fields)) {
            fields[name] = f.x
              ? { x: 1, t: f.t, c: f.c }
              : { v: encodeValue(doc[name]), t: f.t, c: f.c, ...elemsToWire(f) };
          }
        }
        out.push({ coll, id: rec.id, scope: rec.scope, fields, vv: rec.vv, ...(rec.del ? { del: rec.del } : {}) });
      }
    }
    return out;
  }

  // --- serving a peer ---------------------------------------------------------------

  service(authorizer?: SyncAuthorizer): SyncService {
    return new SyncService(this, authorizer);
  }

  /** @internal used by SyncService: drops push promises a peer's earlier round left. */
  peerRoundStarted(peerId: string): void {
    this.inflight.releaseOwner(`offer:${peerId}`);
  }

  /** @internal used by SyncService */
  async servePull(from: string, req: PullRequest, authorizer?: SyncAuthorizer): Promise<PullResponse> {
    await this.capture();
    const scopes = authorizer ? await authorizer.readableScopes() : null;
    const sig = scopes ? createHash('sha1').update([...scopes].sort().join('|')).digest('hex').slice(0, 16) : '*';
    const cursor = req.sig === sig ? req.cursor : 0;
    if (req.ack) {
      if (!authorizer) this.recordPeerHolds(from, req.ack.epoch, req.cursor, 'pushedSeq');
      return { docs: [], next: req.cursor, more: false, sig };
    }
    const limit = Math.max(1, Math.min(req.limit, 2000));
    if (req.ids) {
      const recs: DocRec[] = [];
      for (const ref of req.ids.slice(0, 5000)) {
        const rec = this.meta.get(recKey(ref.coll, ref.id));
        if (rec && (!scopes || scopes.has(rec.scope))) recs.push(rec);
      }
      const docs = await this.toWire(recs);
      this.traffic.docsSent += docs.length;
      return { docs, next: req.cursor, more: false, sig };
    }
    const head = this.meta.seq;
    const { recs, more } = this.meta.since(scopes, cursor, limit, from);
    const next = more ? recs[recs.length - 1]!.seq : head;
    if (req.headersOnly) {
      this.traffic.headersSent += recs.length;
      return { docs: [], headers: recs.map(toHeader), next, more, sig };
    }
    const docs = await this.toWire(recs);
    this.traffic.docsSent += docs.length;
    return { docs, next, more, sig };
  }

  /** @internal used by SyncService */
  async servePush(from: string, req: PushRequest, authorizer?: SyncAuthorizer): Promise<PushResponse> {
    await this.capture();
    if (req.offer) {
      this.traffic.headersReceived += req.offer.length;
      const wanted = req.offer
        .filter((h) => COLL_ORDER.has(h.coll) && headerNeeded(this.meta.get(recKey(h.coll, h.id)), h))
        .map((h) => recKey(h.coll, h.id));
      // Hold what we asked for until this peer's push arrives, so a concurrent pull round
      // waits for it instead of fetching the same documents from someone else. A serve
      // handler must never wait itself: links deliver one message at a time, so waiting
      // here could block the very reply the other round is waiting for. A document a
      // pull round already claimed is still asked for; that race costs bytes, not data.
      this.inflight.claim(wanted, `offer:${from}`, OFFER_HOLD_MS);
      return { accepted: 0, rejected: [], need: wanted };
    }
    let accepted = 0;
    const rejected: PushRejection[] = [];
    const ordered = [...req.docs].sort(
      (a, b) => (COLL_ORDER.get(a.coll) ?? 99) - (COLL_ORDER.get(b.coll) ?? 99)
    );
    const existing = await this.prefetch(ordered);
    for (const wire of ordered) {
      if (!COLL_ORDER.has(wire.coll)) {
        rejected.push({ coll: wire.coll, id: wire.id, reason: 'collection does not replicate' });
        continue;
      }
      const check = authorizer
        ? (merge: MergeOutcome, existing: Doc | null) =>
            authorizer.checkWrite(wire, existing, merge.takeRemote, (name) => mergedValue(merge, wire, existing, name))
        : undefined;
      let result: Awaited<ReturnType<SyncEngine['applyRemote']>>;
      try {
        result = await this.applyRemote(wire, from, check, existing.get(recKey(wire.coll, wire.id)));
      } catch (error) {
        result = { applied: false, conflicts: 0, rejected: `store error: ${(error as Error).message}` };
      }
      this.traffic.docsReceived += 1;
      if (!result.rejected && !result.applied) this.traffic.duplicates += 1;
      if (result.rejected) {
        rejected.push({ coll: wire.coll, id: wire.id, reason: result.rejected });
        this.pushLog({
          at: new Date(this.now()).toISOString(),
          kind: 'rejected',
          peerId: from,
          rejection: { coll: wire.coll, id: wire.id, reason: result.rejected },
        });
      } else {
        accepted += 1;
      }
    }
    // The offer this push answers is fulfilled (or the peer sent less than promised).
    this.inflight.releaseOwner(`offer:${from}`);
    if (req.through && rejected.length === 0 && !authorizer) {
      this.recordPeerHolds(from, req.through.epoch, req.through.seq, 'pulledSeq');
    }
    if (req.more) this.scheduleDeferredFinish();
    else await this.finishApply();
    return { accepted, rejected };
  }

  /** Stored documents for a batch in one query per collection, instead of one per document. */
  private async prefetch(wires: WireDoc[]): Promise<Map<string, Doc | null>> {
    const found = new Map<string, Doc | null>();
    const byColl = new Map<ReplicatedCollection, string[]>();
    for (const wire of wires) {
      if (!COLL_ORDER.has(wire.coll)) continue;
      const list = byColl.get(wire.coll) ?? [];
      list.push(wire.id);
      byColl.set(wire.coll, list);
    }
    for (const [coll, ids] of byColl) {
      for (let i = 0; i < ids.length; i += this.batchSize) {
        const chunk = ids.slice(i, i + this.batchSize);
        for (const id of chunk) found.set(recKey(coll, id), null);
        const docs = await this.inner.collection(coll).find({ _id: { $in: chunk } });
        for (const doc of docs) found.set(recKey(coll, String(doc._id)), doc);
      }
    }
    this.prefetchedAt = this.meta.seq;
    return found;
  }

  private prefetchedAt = -1;
  /** A prefetched document is stale if applying an earlier document of the batch rewrote it. */
  private touchedSincePrefetch(key: string): boolean {
    return this.touched.has(key) && (this.meta.get(key)?.seq ?? 0) > this.prefetchedAt;
  }

  // --- syncing with a peer ----------------------------------------------------------

  /**
   * One full reconciliation with a peer: push what it is missing, pull what we are
   * missing, repeat until a round changes nothing locally (merges can create new
   * local content, such as conflict activities, that the peer should also receive).
   */
  async syncWith(transport: SyncTransport, options: SyncWithOptions = {}): Promise<SyncResult> {
    const started = performance.now();
    const hello = await transport.hello({
      protocol: PROTOCOL_VERSION,
      nodeId: this.nodeId,
      epoch: this.meta.epoch,
    });
    if (hello.protocol !== PROTOCOL_VERSION) {
      throw new Error(`sync protocol mismatch: peer speaks ${hello.protocol}, this build ${PROTOCOL_VERSION}`);
    }
    const peerId = hello.nodeId;
    // A push this peer promised in a round that died must not hold our pulls. If its
    // round is in fact still running, the worst case is one duplicate document.
    this.peerRoundStarted(peerId);
    let cursor = this.meta.peer(peerId);
    if (!cursor || cursor.epoch !== hello.epoch) {
      cursor = { epoch: hello.epoch, pushedSeq: 0, pulledSeq: 0 };
    }

    const result: SyncResult = {
      peerId,
      pulled: 0,
      pushed: 0,
      rejected: [],
      conflicts: 0,
      rounds: 0,
      durationMs: 0,
      traffic: emptyTraffic(),
    };

    await this.capture();
    for (let round = 1; round <= MAX_ROUNDS; round++) {
      result.rounds = round;
      await this.pushTo(transport, peerId, cursor, result, options);
      await this.pullFrom(transport, peerId, cursor, result, options);
      cursor.lastSyncedAt = new Date(this.now()).toISOString();
      this.saveCursor(peerId, cursor);
      await this.finishApply();
      const stillPending =
        this.meta.countSince(null, cursor.pushedSeq, peerId) > 0 || this.meta.dirtyCount() > 0;
      if (!stillPending) break;
    }

    if (options.shareProgress) {
      // Tell the peer how far we pulled, so its own round toward us starts from there.
      await transport
        .pull({ from: this.nodeId, cursor: cursor.pulledSeq, limit: 0, sig: cursor.sig, ack: { epoch: this.meta.epoch } })
        .catch(() => undefined);
    }
    result.durationMs = performance.now() - started;
    addTraffic(this.traffic, result.traffic);
    this.pushLog({
      at: new Date(this.now()).toISOString(),
      kind: 'sync',
      peerId,
      pulled: result.pulled,
      pushed: result.pushed,
    });
    return result;
  }

  private async pushTo(
    transport: SyncTransport,
    peerId: string,
    cursor: { pushedSeq: number },
    result: SyncResult,
    options: SyncWithOptions
  ): Promise<number> {
    let total = 0;
    for (;;) {
      await this.capture();
      const head = this.meta.seq;
      const { recs, more } = this.meta.since(null, cursor.pushedSeq, this.batchSize, peerId);
      if (recs.length === 0) {
        cursor.pushedSeq = Math.max(cursor.pushedSeq, head);
        return total;
      }
      let toSend = recs;
      if (options.headersFirst) {
        result.traffic.headersSent += recs.length;
        const offered = await transport.push({ from: this.nodeId, docs: [], offer: recs.map(toHeader) });
        // A peer that predates offers returns no `need`: send everything, as before.
        if (offered.need) {
          const wanted = new Set(offered.need);
          toSend = recs.filter((r) => wanted.has(recKey(r.coll, r.id)));
        }
      }
      const docs = await this.toWire(toSend);
      const nextSeq = more ? recs[recs.length - 1]!.seq : Math.max(head, recs[recs.length - 1]!.seq);
      const through =
        options.shareProgress && !more && result.rejected.length === 0
          ? { through: { seq: nextSeq, epoch: this.meta.epoch } }
          : {};
      if (docs.length > 0 || 'through' in through) {
        result.traffic.docsSent += docs.length;
        const response = await transport.push({ from: this.nodeId, docs, ...(more ? { more: true } : {}), ...through });
        result.pushed += response.accepted;
        total += response.accepted;
        for (const rejection of response.rejected) {
          result.rejected.push(rejection);
          this.pushLog({ at: new Date(this.now()).toISOString(), kind: 'rejected', peerId, rejection });
        }
      }
      cursor.pushedSeq = nextSeq;
      if (!more) return total;
    }
  }

  private async pullFrom(
    transport: SyncTransport,
    peerId: string,
    cursor: { pulledSeq: number; sig?: string },
    result: SyncResult,
    options: SyncWithOptions
  ): Promise<number> {
    let total = 0;
    for (;;) {
      const response = await transport.pull({
        from: this.nodeId,
        cursor: cursor.pulledSeq,
        limit: this.batchSize,
        sig: cursor.sig,
        ...(options.headersFirst ? { headersOnly: true } : {}),
      });
      if (!response.headers) {
        result.traffic.docsReceived += response.docs.length;
        total += await this.applyPulled(response.docs, peerId, result);
      } else {
        result.traffic.headersReceived += response.headers.length;
        total += await this.fetchNeeded(transport, response.headers, response.sig, peerId, result);
      }
      cursor.pulledSeq = response.next;
      cursor.sig = response.sig;
      if (!response.more) return total;
    }
  }

  /**
   * Fetches the documents `headers` says we lack, without fetching one that another
   * round is already bringing in: those are waited for and re-judged afterwards. Our
   * own claims are released before waiting, so rounds never wait on each other in a
   * cycle. If the other round failed, the document is still needed and is fetched here.
   */
  private async fetchNeeded(
    transport: SyncTransport,
    headers: WireHeader[],
    sig: string,
    peerId: string,
    result: SyncResult
  ): Promise<number> {
    const needed = (hs: WireHeader[]) => hs.filter((h) => headerNeeded(this.meta.get(recKey(h.coll, h.id)), h));
    const byKey = new Map(headers.map((h) => [recKey(h.coll, h.id), h]));
    const fetch = async (keys: string[]): Promise<number> => {
      if (keys.length === 0) return 0;
      try {
        const res = await transport.pull({
          from: this.nodeId,
          cursor: 0,
          limit: this.batchSize,
          sig,
          ids: keys.map((k) => ({ coll: byKey.get(k)!.coll, id: byKey.get(k)!.id })),
        });
        result.traffic.docsReceived += res.docs.length;
        return await this.applyPulled(res.docs, peerId, result);
      } finally {
        this.inflight.release(keys);
      }
    };
    let total = 0;
    const first = needed(headers).map((h) => recKey(h.coll, h.id));
    const { mine, busyKeys } = this.inflight.claim(first, `pull:${peerId}`);
    total += await fetch(mine);
    if (busyKeys.length > 0) {
      await this.inflight.settle(busyKeys, OFFER_HOLD_MS);
      const still = needed(busyKeys.map((k) => byKey.get(k)!)).map((h) => recKey(h.coll, h.id));
      // Claim again: anything someone else re-claimed meanwhile is theirs to bring in;
      // if they fail, our cursor has not passed it on their side, so it comes next time.
      const again = this.inflight.claim(still, `pull:${peerId}`);
      total += await fetch(again.mine);
      for (const k of again.busyKeys) {
        // Rare: claimed by yet another round. Fetch anyway rather than risk skipping it.
        const h = byKey.get(k)!;
        if (headerNeeded(this.meta.get(k), h)) total += await fetch([k]);
      }
    }
    return total;
  }

  /** Applies pulled documents; counts no-op applies as duplicates. */
  private async applyPulled(incoming: WireDoc[], peerId: string, result: SyncResult): Promise<number> {
    let total = 0;
    for (const wire of incoming) {
      let applied: Awaited<ReturnType<SyncEngine['applyRemote']>>;
      try {
        applied = await this.applyRemote(wire, peerId);
      } catch (error) {
        // One document the local store refuses must not wedge every later sync.
        const rejection = { coll: wire.coll, id: wire.id, reason: `store error: ${(error as Error).message}` };
        result.rejected.push(rejection);
        this.pushLog({ at: new Date(this.now()).toISOString(), kind: 'rejected', peerId, rejection });
        continue;
      }
      if (applied.applied) {
        result.pulled += 1;
        total += 1;
      } else if (!applied.rejected) {
        result.traffic.duplicates += 1;
      }
      result.conflicts += applied.conflicts;
    }
    return total;
  }

  /**
   * The peer is known to hold (or to have pulled) our documents up to `seq`, or we
   * hold the peer's up to `seq`: advance the matching cursor, never backwards.
   */
  private recordPeerHolds(peerId: string, epoch: string, seq: number, field: 'pushedSeq' | 'pulledSeq'): void {
    let cursor = this.meta.peer(peerId);
    if (!cursor || cursor.epoch !== epoch) cursor = { epoch, pushedSeq: 0, pulledSeq: 0 };
    if (seq <= cursor[field]) return;
    this.meta.setPeer(peerId, { ...cursor, [field]: seq });
  }

  /** Saves a round's cursor without moving back progress recorded meanwhile by the peer. */
  private saveCursor(peerId: string, cursor: { epoch: string; pushedSeq: number; pulledSeq: number; sig?: string; lastSyncedAt?: string }): void {
    const stored = this.meta.peer(peerId);
    if (stored && stored.epoch === cursor.epoch && (cursor.sig === undefined || cursor.sig === '*')) {
      cursor.pushedSeq = Math.max(cursor.pushedSeq, stored.pushedSeq);
      cursor.pulledSeq = Math.max(cursor.pulledSeq, stored.pulledSeq);
    }
    this.meta.setPeer(peerId, cursor);
  }

  // --- status -----------------------------------------------------------------------

  /** Pending-change count, last-sync time and per-peer progress. */
  async status(): Promise<SyncStatus> {
    const peers: PeerStatus[] = this.meta.peers().map(([peerId, cursor]) => ({
      peerId,
      epoch: cursor.epoch,
      pushedSeq: cursor.pushedSeq,
      pulledSeq: cursor.pulledSeq,
      lastSyncedAt: cursor.lastSyncedAt,
      pendingChanges: this.meta.countSince(null, cursor.pushedSeq, peerId),
    }));
    const dirty = this.meta.dirtyCount();
    const pending = peers.length === 0
      ? this.meta.countSince(null, 0) + dirty
      : Math.max(...peers.map((p) => p.pendingChanges)) + dirty;
    const last = peers.map((p) => p.lastSyncedAt).filter(Boolean).sort().pop();
    return {
      nodeId: this.nodeId,
      role: this.role,
      pendingChanges: pending,
      lastSyncedAt: last,
      documents: this.meta.size,
      tombstones: this.meta.tombstoneCount(),
      peers,
      traffic: { ...this.traffic },
    };
  }
}

/** How a keyed array's merged value is put together from the two sides (`buildKeyed`). */
function keyedPlan(merge: MergeOutcome, name: string, merged: FieldRec): MergeOutcome['arrays'][string] {
  return (
    merge.arrays[name] ?? {
      pick: Object.fromEntries(
        Object.entries(merged.el ?? {})
          .filter(([, e]) => !e.d)
          .map(([id, e]) => [id, Object.fromEntries(Object.keys(e.f).filter((sub) => !e.f[sub]!.x).map((sub) => [sub, 'r' as const]))])
      ),
      order: orderOf(merged.el ?? {}, merged.o),
      mixed: false,
    }
  );
}

/** The (encoded) value `name` will have once this merge is applied; undefined when it is removed. */
function mergedValue(merge: MergeOutcome, wire: WireDoc, existing: Doc | null, name: string): unknown {
  const field = wire.fields[name];
  const merged = merge.fields[name];
  if (!field || merged?.x) return undefined;
  if (!merged?.el) return field.v;
  return buildKeyed(keyedPlan(merge, name, merged), existing ? encodeValue(existing[name]) : undefined, field.v);
}

/** The server side of the protocol; what every listener delegates to. */
export class SyncService {
  constructor(
    private readonly engine: SyncEngine,
    private readonly authorizer?: SyncAuthorizer
  ) {}

  async hello(req: HelloRequest): Promise<HelloResponse> {
    // A peer runs one round toward us at a time, so a new hello means any push it
    // promised in an earlier round (an answered offer) is not coming.
    this.engine.peerRoundStarted(req.nodeId);
    return {
      protocol: PROTOCOL_VERSION,
      nodeId: this.engine.nodeId,
      epoch: this.engine.meta.epoch,
      role: this.engine.role,
      ...(this.authorizer?.userId ? { userId: this.authorizer.userId } : {}),
    };
  }

  pull(req: PullRequest): Promise<PullResponse> {
    return this.engine.servePull(req.from, req, this.authorizer);
  }

  push(req: PushRequest): Promise<PushResponse> {
    return this.engine.servePush(req.from, req, this.authorizer);
  }
}
