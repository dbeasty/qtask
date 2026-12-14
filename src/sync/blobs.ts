/**
 * Photo bytes between peers (shopping plan Phase 8b, docs/Shopping_Plan.md §4).
 *
 * The engine replicates `attachments` documents; the image bytes stay in object storage under
 * the document's `storageKey` / `thumbKey`. This module moves those bytes, addressed by content:
 * a blob is named by the sha256 of its (already stripped) bytes and a variant, `full` (the
 * image, the document's `sha256`) or `thumb` (its thumbnail, `thumbSha256`).
 *
 *   receiver: missing() -> blobGet(refs) -> accept(): verify hash, re-strip, store under every
 *             local document that references the hash and lacks the bytes
 *   sender:   read(ref) only for a live attachment the asking peer may read (its scope is one
 *             of the authorizer's `readableScopes()`, the same rule as a pull)
 *   push:     blobNeed(refs) -> the peer answers what it lacks -> blobPut(those)
 *
 * Safety:
 * - Bytes are only ever stored for an attachment document the receiver already holds (and, on
 *   the hub, that the pushing user may read), under that document's own storage key. Bytes for
 *   no known document go to a small bounded cache (they may have overtaken their document on
 *   the link) and are promoted, or evicted, later.
 * - The sha256 is checked before anything is stored, so a peer cannot substitute an image.
 * - EXIF / location: every stored photo was stripped when it was uploaded, and the hash is of
 *   the stripped bytes. A receiver strips again (`stripImageMetadata`); bytes that change are
 *   refused (they cannot match the hash once stripped, and they carry metadata).
 * - Size: per-blob limits (the upload limits), a cap on refs per request and on the bytes of
 *   one answer, so neither side can be made to hold or send unbounded data in one exchange.
 * - Bluetooth carries thumbnails only (`variantsFor('ble')`); the serving side enforces it too.
 */

import { createHash } from 'node:crypto';
import type { Doc } from '../data/types.js';
import type { ObjectStorage } from '../services/storage/types.js';
import { ImageFormatError, sniffImageType, stripImageMetadata } from '../utils/images.js';
import type { SyncEngine } from './engine.js';
import { isLive, recKey } from './meta.js';
import type { SyncAuthorizer } from './types.js';

export type BlobVariant = 'full' | 'thumb';

export interface BlobRef {
  sha256: string;
  variant: BlobVariant;
}

export interface BlobPayload extends BlobRef {
  contentType: string;
  /** base64 of the bytes. */
  data: string;
}

export interface BlobRefusal extends BlobRef {
  reason: string;
}

export interface BlobNeedRequest {
  refs: BlobRef[];
}
export interface BlobNeedResponse {
  /** The refs the peer wants pushed. */
  need: BlobRef[];
  /** How many of the request's refs were looked at (a server caps it); ask again for the rest. */
  checked?: number;
}

export interface BlobGetRequest {
  refs: BlobRef[];
  /** Byte budget for this answer; the server may use less. */
  maxBytes?: number;
}
export interface BlobGetResponse {
  blobs: BlobPayload[];
  /** Refs the server will not or cannot send. Refs in neither list did not fit the budget. */
  refused: BlobRefusal[];
}

export interface BlobPutRequest {
  blobs: BlobPayload[];
}
export interface BlobPutResponse {
  stored: BlobRef[];
  rejected: BlobRefusal[];
}

/** What a peer that serves blobs answers. Implemented by the hub routes, `LinkRpc`, loopback. */
export interface BlobTransport {
  readonly kind: string;
  blobNeed(req: BlobNeedRequest): Promise<BlobNeedResponse>;
  blobGet(req: BlobGetRequest): Promise<BlobGetResponse>;
  blobPut(req: BlobPutRequest): Promise<BlobPutResponse>;
}

export function isBlobTransport(value: unknown): value is BlobTransport {
  const t = value as Partial<BlobTransport> | null;
  return Boolean(t && typeof t.blobGet === 'function' && typeof t.blobNeed === 'function' && typeof t.blobPut === 'function');
}

export interface BlobLimits {
  /** Largest full image accepted or sent (the upload limit). */
  maxFullBytes: number;
  /** Largest thumbnail accepted or sent. */
  maxThumbBytes: number;
  /** Refs looked at per request; the rest of a longer list is ignored. */
  maxRefsPerRequest: number;
  /** Bytes of one get answer or put request, before base64. */
  maxBatchBytes: number;
  /** The cache of bytes that arrived before their document. */
  cacheBytes: number;
  cacheEntries: number;
}

/** Same numbers as `config.attachments` (PHOTO_MAX_BYTES, PHOTO_MAX_THUMB_BYTES) by default. */
export const DEFAULT_BLOB_LIMITS: BlobLimits = {
  maxFullBytes: 10 * 1024 * 1024,
  maxThumbBytes: 1024 * 1024,
  maxRefsPerRequest: 64,
  maxBatchBytes: 12 * 1024 * 1024,
  cacheBytes: 16 * 1024 * 1024,
  cacheEntries: 64,
};

/** Bluetooth is far too slow for full images: thumbnails only, small answers. */
export const BLE_BATCH_BYTES = 256 * 1024;

export function variantsFor(kind: string): BlobVariant[] {
  return kind === 'ble' ? ['thumb'] : ['full', 'thumb'];
}

const SHA256 = /^[0-9a-f]{64}$/;

export function isBlobRef(value: unknown): value is BlobRef {
  const ref = value as Partial<BlobRef> | null;
  return Boolean(
    ref && typeof ref.sha256 === 'string' && SHA256.test(ref.sha256) && (ref.variant === 'full' || ref.variant === 'thumb')
  );
}

const refKey = (ref: BlobRef): string => `${ref.variant}:${ref.sha256}`;
const sha256Hex = (body: Buffer): string => createHash('sha256').update(body).digest('hex');

/** The hash a document's thumbnail has: its own, or the image's when the image is its thumbnail. */
export function thumbHashOf(doc: Doc): string | undefined {
  if (typeof doc.thumbSha256 === 'string' && doc.thumbSha256) return doc.thumbSha256;
  if (doc.thumbKey === doc.storageKey && typeof doc.sha256 === 'string') return doc.sha256;
  return undefined;
}

function keyFor(doc: Doc, variant: BlobVariant): string | undefined {
  const key = variant === 'full' ? doc.storageKey : doc.thumbKey;
  return typeof key === 'string' && key ? key : undefined;
}

function hashFor(doc: Doc, variant: BlobVariant): string | undefined {
  return variant === 'full' ? (typeof doc.sha256 === 'string' ? doc.sha256 : undefined) : thumbHashOf(doc);
}

interface Holder {
  doc: Doc;
  key: string;
}

export interface BlobStoreOptions {
  /** The engine whose store and sync records say which photos this peer has, and their scopes. */
  engine: SyncEngine;
  /** The store's object storage, or a getter (the process-wide one is swapped in tests). */
  storage: ObjectStorage | (() => ObjectStorage);
  limits?: Partial<BlobLimits>;
}

export type AcceptOutcome = 'stored' | 'duplicate' | 'cached';

export class BlobRejected extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = 'BlobRejected';
  }
}

/** Counters since the store was made, for status and tests. */
export interface BlobCounters {
  stored: number;
  served: number;
  rejected: number;
  /** Bytes already held under another document with the same hash, copied locally. */
  localCopies: number;
  /** Arrived bytes that were already held. */
  duplicates: number;
}

/**
 * One peer's photo bytes: what it lacks, what it can serve, and storing what arrives. Knows
 * documents through the sync store (and their scopes through the sync records).
 */
export class BlobStore {
  readonly limits: BlobLimits;
  readonly counters: BlobCounters = { stored: 0, served: 0, rejected: 0, localCopies: 0, duplicates: 0 };
  /** Bytes that arrived before any document referencing them; insertion order = LRU order. */
  private readonly cache = new Map<string, { payload: BlobPayload; body: Buffer }>();
  private cachedBytes = 0;

  constructor(private readonly options: BlobStoreOptions) {
    this.limits = { ...DEFAULT_BLOB_LIMITS, ...options.limits };
  }

  private get storage(): ObjectStorage {
    const s = this.options.storage;
    return typeof s === 'function' ? s() : s;
  }

  private get attachments() {
    return this.options.engine.store.inner.collection('attachments');
  }

  /** The live sync record of a photo: none for one that does not replicate (staged) or is gone. */
  private liveRec(doc: Doc) {
    const rec = this.options.engine.meta.get(recKey('attachments', String(doc._id)));
    return rec && isLive(rec) ? rec : undefined;
  }

  private inScopes(doc: Doc, scopes: Set<string> | null): boolean {
    const rec = this.liveRec(doc);
    return Boolean(rec && (!scopes || scopes.has(rec.scope)));
  }

  /** Makes sure photo documents written since the last round have sync records. */
  private async capture(): Promise<void> {
    await this.options.engine.capture();
  }

  maxBytes(variant: BlobVariant): number {
    return variant === 'full' ? this.limits.maxFullBytes : this.limits.maxThumbBytes;
  }

  /** Live attachments this peer holds that reference `ref`, limited to `scopes` when given. */
  async holders(ref: BlobRef, scopes: Set<string> | null): Promise<Holder[]> {
    const filter = ref.variant === 'full' ? { sha256: ref.sha256 } : { $or: [{ thumbSha256: ref.sha256 }, { sha256: ref.sha256 }] };
    await this.capture();
    const docs = await this.attachments.find(filter);
    const out: Holder[] = [];
    for (const doc of docs) {
      if (hashFor(doc, ref.variant) !== ref.sha256) continue;
      const key = keyFor(doc, ref.variant);
      if (!key) continue;
      const rec = this.liveRec(doc);
      if (!rec) continue;
      if (scopes && !scopes.has(rec.scope)) continue;
      out.push({ doc, key });
    }
    return out;
  }

  async hasKey(key: string): Promise<boolean> {
    const storage = this.storage;
    if (storage.has) return storage.has(key);
    return (await storage.get(key)) !== null;
  }

  /**
   * Refs whose bytes this peer lacks, for the given variants. Bytes held under another
   * document with the same hash are copied locally instead (dedupe), and cached arrivals whose
   * document has since come are stored first.
   */
  async missing(variants: readonly BlobVariant[] = ['full', 'thumb'], scopes: Set<string> | null = null): Promise<BlobRef[]> {
    await this.promoteCached();
    await this.capture();
    const docs = await this.attachments.find({});
    const lacking = new Map<string, { ref: BlobRef; keys: string[]; source?: string }>();
    for (const doc of docs) {
      if (!this.inScopes(doc, scopes)) continue;
      for (const variant of variants) {
        const sha256 = hashFor(doc, variant);
        const key = keyFor(doc, variant);
        if (!sha256 || !SHA256.test(sha256) || !key) continue;
        // A photo without its own thumbnail: the image is the thumbnail, one blob not two.
        if (variant === 'thumb' && variants.includes('full') && key === keyFor(doc, 'full')) continue;
        const ref = { sha256, variant };
        const entry = lacking.get(refKey(ref)) ?? { ref, keys: [] };
        lacking.set(refKey(ref), entry);
        if (await this.hasKey(key)) entry.source ??= key;
        else if (!entry.keys.includes(key)) entry.keys.push(key);
      }
    }
    const out: BlobRef[] = [];
    for (const entry of lacking.values()) {
      if (entry.keys.length === 0) continue;
      if (entry.source && (await this.copyLocal(entry.source, entry.keys, entry.ref))) continue;
      out.push(entry.ref);
    }
    return out;
  }

  /** Refs this peer holds bytes for (for offering them to a peer). */
  async held(variants: readonly BlobVariant[] = ['full', 'thumb'], scopes: Set<string> | null = null): Promise<BlobRef[]> {
    await this.capture();
    const docs = await this.attachments.find({});
    const seen = new Map<string, BlobRef>();
    for (const doc of docs) {
      if (!this.inScopes(doc, scopes)) continue;
      for (const variant of variants) {
        const sha256 = hashFor(doc, variant);
        const key = keyFor(doc, variant);
        if (!sha256 || !SHA256.test(sha256) || !key) continue;
        // A photo without its own thumbnail: the image is the thumbnail, one blob not two.
        if (variant === 'thumb' && variants.includes('full') && key === keyFor(doc, 'full')) continue;
        const ref = { sha256, variant };
        if (seen.has(refKey(ref))) continue;
        if (await this.hasKey(key)) seen.set(refKey(ref), ref);
      }
    }
    return [...seen.values()];
  }

  /** Of `refs`, the ones a document in `scopes` references and no local copy exists of. */
  async need(refs: readonly BlobRef[], scopes: Set<string> | null): Promise<BlobRef[]> {
    const out: BlobRef[] = [];
    for (const ref of refs) {
      const holders = await this.holders(ref, scopes);
      if (holders.length === 0) continue;
      const lacking: string[] = [];
      let source: string | undefined;
      for (const h of holders) {
        if (await this.hasKey(h.key)) source ??= h.key;
        else lacking.push(h.key);
      }
      if (lacking.length === 0) continue;
      if (source && (await this.copyLocal(source, lacking, ref))) continue;
      out.push(ref);
    }
    return out;
  }

  private async copyLocal(source: string, keys: string[], ref: BlobRef): Promise<boolean> {
    const stored = await this.storage.get(source);
    if (!stored || sha256Hex(stored.body) !== ref.sha256) return false;
    for (const key of keys) await this.storage.put(key, stored.body, stored.contentType);
    this.counters.localCopies += keys.length;
    return true;
  }

  /** The bytes of `ref`, if a document in `scopes` references it and this peer holds them intact. */
  async read(ref: BlobRef, scopes: Set<string> | null): Promise<BlobPayload | BlobRefusal> {
    const holders = await this.holders(ref, scopes);
    if (holders.length === 0) return { ...ref, reason: 'not found' };
    for (const h of holders) {
      const stored = await this.storage.get(h.key);
      if (!stored) continue;
      if (stored.body.length > this.maxBytes(ref.variant)) return { ...ref, reason: 'too large' };
      // A damaged local copy is never passed on.
      if (sha256Hex(stored.body) !== ref.sha256) continue;
      this.counters.served += 1;
      return { ...ref, contentType: stored.contentType, data: stored.body.toString('base64') };
    }
    return { ...ref, reason: 'bytes not held' };
  }

  /**
   * Verifies and stores bytes that came from a peer. Throws `BlobRejected` with the reason
   * when they are refused. `scopes` limits which documents' storage the bytes may fill (the
   * pushing user's readable scopes on the hub; null for a trusted peer).
   */
  async accept(payload: BlobPayload, scopes: Set<string> | null): Promise<AcceptOutcome> {
    try {
      const body = this.verify(payload);
      return await this.store(payload, body, scopes);
    } catch (error) {
      if (error instanceof BlobRejected) this.counters.rejected += 1;
      throw error;
    }
  }

  /** Checks a payload's shape, size, hash, type and metadata; returns its bytes. */
  verify(payload: BlobPayload): Buffer {
    if (!isBlobRef(payload) || typeof payload.data !== 'string') throw new BlobRejected('malformed');
    const max = this.maxBytes(payload.variant);
    // Checked before decoding, so an oversized string is never turned into a buffer.
    if (payload.data.length > Math.ceil(max / 3) * 4 + 4) throw new BlobRejected('too large');
    const body = Buffer.from(payload.data, 'base64');
    if (body.length === 0) throw new BlobRejected('empty');
    if (body.length > max) throw new BlobRejected('too large');
    if (sha256Hex(body) !== payload.sha256) throw new BlobRejected('hash mismatch');
    const type = sniffImageType(body);
    if (!type) throw new BlobRejected('not an image');
    let stripped: Buffer;
    try {
      stripped = stripImageMetadata(body, type);
    } catch (error) {
      if (error instanceof ImageFormatError) throw new BlobRejected('damaged image');
      throw error;
    }
    // Stored photos were stripped on upload and hashed after; bytes that still carry metadata
    // did not come from one.
    if (!stripped.equals(body)) throw new BlobRejected('carries metadata');
    payload.contentType = type;
    return body;
  }

  private async store(payload: BlobPayload, body: Buffer, scopes: Set<string> | null): Promise<AcceptOutcome> {
    const holders = await this.holders(payload, scopes);
    if (holders.length === 0) {
      // On the hub (scoped) bytes for a document the user cannot read are refused outright;
      // a trusted peer's may have overtaken their document and are cached for a while.
      if (scopes) throw new BlobRejected('no readable photo references it');
      this.remember(payload, body);
      return 'cached';
    }
    let stored = 0;
    for (const h of holders) {
      if (await this.hasKey(h.key)) continue;
      await this.storage.put(h.key, body, payload.contentType);
      stored += 1;
    }
    if (stored === 0) {
      this.counters.duplicates += 1;
      return 'duplicate';
    }
    this.counters.stored += stored;
    return 'stored';
  }

  private remember(payload: BlobPayload, body: Buffer): void {
    const key = refKey(payload);
    const old = this.cache.get(key);
    if (old) {
      this.cache.delete(key);
      this.cachedBytes -= old.body.length;
    }
    if (body.length > this.limits.cacheBytes) return;
    this.cache.set(key, { payload: { ...payload, data: '' }, body });
    this.cachedBytes += body.length;
    // Evict least recently added until within both bounds.
    for (const [k, entry] of this.cache) {
      if (this.cachedBytes <= this.limits.cacheBytes && this.cache.size <= this.limits.cacheEntries) break;
      this.cache.delete(k);
      this.cachedBytes -= entry.body.length;
    }
  }

  /** Bytes and entries held in the arrival cache. */
  cacheUsage(): { entries: number; bytes: number } {
    return { entries: this.cache.size, bytes: this.cachedBytes };
  }

  /** Stores cached arrivals whose document has come since. */
  async promoteCached(): Promise<number> {
    let promoted = 0;
    for (const [key, entry] of [...this.cache]) {
      const holders = await this.holders(entry.payload, null);
      if (holders.length === 0) continue;
      this.cache.delete(key);
      this.cachedBytes -= entry.body.length;
      if ((await this.store(entry.payload, entry.body, null)) === 'stored') promoted += 1;
    }
    return promoted;
  }
}

export interface BlobServiceOptions {
  /** Restricts what the peer may read and fill to its readable scopes (the hub). */
  authorizer?: SyncAuthorizer;
  /**
   * The same restriction, asked for on every request: for a link that outlives a change of
   * who the peer is or which projects it shares. Null = everything (a trusted peer).
   */
  scopes?: () => Promise<Set<string> | null>;
  /** The link kind; `ble` serves and accepts thumbnails only. */
  kind?: string;
}

/** The serving side, what a listener delegates to (like `SyncService` for documents). */
export class BlobService implements Omit<BlobTransport, 'kind'> {
  private scopesPromise?: Promise<Set<string> | null>;

  constructor(
    private readonly blobs: BlobStore,
    private readonly options: BlobServiceOptions = {}
  ) {}

  /** Scopes are read once per service: a service is made per request (hub) or per link round. */
  private scopes(): Promise<Set<string> | null> {
    if (this.options.scopes) return this.options.scopes();
    this.scopesPromise ??= this.options.authorizer ? this.options.authorizer.readableScopes() : Promise.resolve(null);
    return this.scopesPromise;
  }

  private allowed(ref: BlobRef): string | null {
    return variantsFor(this.options.kind ?? '').includes(ref.variant) ? null : 'thumbnails only over bluetooth';
  }

  private batchBytes(): number {
    return this.options.kind === 'ble' ? Math.min(BLE_BATCH_BYTES, this.blobs.limits.maxBatchBytes) : this.blobs.limits.maxBatchBytes;
  }

  private refs(list: unknown): BlobRef[] {
    if (!Array.isArray(list)) return [];
    return list.slice(0, this.blobs.limits.maxRefsPerRequest).filter(isBlobRef);
  }

  async blobNeed(req: BlobNeedRequest): Promise<BlobNeedResponse> {
    const looked = this.refs(req?.refs);
    const refs = looked.filter((ref) => this.allowed(ref) === null);
    const checked = Array.isArray(req?.refs) ? Math.min(req.refs.length, this.blobs.limits.maxRefsPerRequest) : 0;
    return { need: await this.blobs.need(refs, await this.scopes()), checked };
  }

  async blobGet(req: BlobGetRequest): Promise<BlobGetResponse> {
    const scopes = await this.scopes();
    const budget = Math.min(
      this.batchBytes(),
      typeof req?.maxBytes === 'number' && req.maxBytes > 0 ? req.maxBytes : Number.POSITIVE_INFINITY
    );
    const blobs: BlobPayload[] = [];
    const refused: BlobRefusal[] = [];
    let used = 0;
    for (const ref of this.refs(req?.refs)) {
      const notAllowed = this.allowed(ref);
      if (notAllowed) {
        refused.push({ ...ref, reason: notAllowed });
        continue;
      }
      const result = await this.blobs.read(ref, scopes);
      if (!('data' in result)) {
        refused.push(result);
        continue;
      }
      const size = Math.floor((result.data.length * 3) / 4);
      // Always send at least one blob per answer (each is within its own limit), then stop at the budget.
      if (blobs.length > 0 && used + size > budget) break;
      if (blobs.length === 0 && size > budget) {
        refused.push({ ...ref, reason: 'too large for this link' });
        continue;
      }
      blobs.push(result);
      used += size;
    }
    return { blobs, refused };
  }

  async blobPut(req: BlobPutRequest): Promise<BlobPutResponse> {
    const scopes = await this.scopes();
    const stored: BlobRef[] = [];
    const rejected: BlobRefusal[] = [];
    const list = Array.isArray(req?.blobs) ? req.blobs.slice(0, this.blobs.limits.maxRefsPerRequest) : [];
    let used = 0;
    for (const payload of list) {
      if (!isBlobRef(payload)) continue;
      const ref = { sha256: payload.sha256, variant: payload.variant };
      const notAllowed = this.allowed(ref);
      if (notAllowed) {
        rejected.push({ ...ref, reason: notAllowed });
        continue;
      }
      used += typeof payload.data === 'string' ? payload.data.length : 0;
      if (used > Math.ceil(this.batchBytes() / 3) * 4 + 4 && stored.length + rejected.length > 0) {
        rejected.push({ ...ref, reason: 'batch too large' });
        continue;
      }
      try {
        await this.blobs.accept(payload, scopes);
        stored.push(ref);
      } catch (error) {
        if (!(error instanceof BlobRejected)) throw error;
        rejected.push({ ...ref, reason: error.reason });
      }
    }
    return { stored, rejected };
  }
}

/** In-process blob transport (tests): every message round-trips through JSON. */
export class LoopbackBlobTransport implements BlobTransport {
  bytesOut = 0;
  bytesIn = 0;
  constructor(
    private readonly service: BlobService,
    readonly kind = 'loopback'
  ) {}

  private async call<Req, Res>(req: Req, fn: (req: Req) => Promise<Res>): Promise<Res> {
    const wire = JSON.stringify(req);
    this.bytesOut += wire.length;
    const res = JSON.stringify(await fn(JSON.parse(wire) as Req));
    this.bytesIn += res.length;
    return JSON.parse(res) as Res;
  }

  blobNeed(req: BlobNeedRequest): Promise<BlobNeedResponse> {
    return this.call(req, (r) => this.service.blobNeed(r));
  }
  blobGet(req: BlobGetRequest): Promise<BlobGetResponse> {
    return this.call(req, (r) => this.service.blobGet(r));
  }
  blobPut(req: BlobPutRequest): Promise<BlobPutResponse> {
    return this.call(req, (r) => this.service.blobPut(r));
  }
}

export interface BlobSyncOptions {
  /** Variants to move. Default: by the transport's kind (`variantsFor`). */
  variants?: BlobVariant[];
  /** Fetch what this peer lacks. Default true. */
  pull?: boolean;
  /** Offer what this peer holds and send what the other side lacks. Default true. */
  push?: boolean;
  /** Only photos in these scopes are asked for, offered, sent or stored. Null/absent = all. */
  scopes?: Set<string> | null;
  /** Byte budget per request. Default: the store's batch limit, or `BLE_BATCH_BYTES` over Bluetooth. */
  batchBytes?: number;
}

export interface BlobSyncResult {
  fetched: number;
  pushed: number;
  /** Refs the peer refused to send, and blobs either side rejected. */
  refused: BlobRefusal[];
  rejected: BlobRefusal[];
  bytesIn: number;
  bytesOut: number;
  /** The peer does not serve blobs (an older version). */
  unsupported?: boolean;
}

function unsupportedError(error: unknown): boolean {
  const e = error as { message?: string; status?: number };
  return e?.status === 404 || /unknown op/.test(String(e?.message ?? ''));
}

/**
 * One blob exchange with a peer: pull the bytes this peer lacks, then push what the peer
 * lacks. Run after a document round, so both sides know the same attachments.
 */
export async function syncBlobs(local: BlobStore, transport: BlobTransport, options: BlobSyncOptions = {}): Promise<BlobSyncResult> {
  const variants = options.variants ?? variantsFor(transport.kind);
  const batchBytes = options.batchBytes ?? (transport.kind === 'ble' ? BLE_BATCH_BYTES : local.limits.maxBatchBytes);
  const result: BlobSyncResult = { fetched: 0, pushed: 0, refused: [], rejected: [], bytesIn: 0, bytesOut: 0 };
  const chunk = local.limits.maxRefsPerRequest;
  const scopes = options.scopes ?? null;
  try {
    if (options.pull !== false) {
      let pending = await local.missing(variants, scopes);
      while (pending.length > 0) {
        const refs = pending.slice(0, chunk);
        const res = await transport.blobGet({ refs, maxBytes: batchBytes });
        const answered = new Set<string>();
        for (const payload of res.blobs ?? []) {
          answered.add(refKey(payload));
          result.bytesIn += Math.floor((payload.data?.length ?? 0) * 0.75);
          try {
            await local.accept(payload, scopes);
            result.fetched += 1;
          } catch (error) {
            if (!(error instanceof BlobRejected)) throw error;
            result.rejected.push({ sha256: payload.sha256, variant: payload.variant, reason: error.reason });
          }
        }
        for (const r of res.refused ?? []) {
          answered.add(refKey(r));
          result.refused.push(r);
        }
        // Refs in neither list did not fit the answer's budget: ask again. An answer that
        // moved nothing ends the loop, so a peer cannot keep us asking.
        if (answered.size === 0) break;
        pending = [...refs.filter((r) => !answered.has(refKey(r))), ...pending.slice(chunk)];
      }
    }
    if (options.push !== false) {
      const held = await local.held(variants, scopes);
      for (let i = 0; i < held.length; ) {
        const asked = held.slice(i, i + chunk);
        const { need, checked } = await transport.blobNeed({ refs: asked });
        // A server that looks at fewer refs per request says how many; continue after those.
        i += typeof checked === 'number' && checked > 0 ? Math.min(checked, asked.length) : asked.length;
        let batch: BlobPayload[] = [];
        let size = 0;
        const flush = async () => {
          if (batch.length === 0) return;
          const res = await transport.blobPut({ blobs: batch });
          result.pushed += res.stored?.length ?? 0;
          result.rejected.push(...(res.rejected ?? []));
          batch = [];
          size = 0;
        };
        for (const ref of (need ?? []).filter(isBlobRef)) {
          if (!variants.includes(ref.variant)) continue;
          const payload = await local.read(ref, scopes);
          if (!('data' in payload)) continue;
          const bytes = Math.floor(payload.data.length * 0.75);
          if (batch.length > 0 && size + bytes > batchBytes) await flush();
          batch.push(payload);
          size += bytes;
          result.bytesOut += bytes;
        }
        await flush();
      }
    }
  } catch (error) {
    if (unsupportedError(error)) return { ...result, unsupported: true };
    throw error;
  }
  return result;
}
