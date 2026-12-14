/**
 * Types shared by the sync engine, its transports and the hub routes.
 * Everything that crosses a transport is plain JSON.
 */

import type { CollectionName } from '../data/types.js';

/** Collections that replicate. Everything else is local-only (see policy.ts). */
export type ReplicatedCollection =
  | 'projects'
  | 'tasks'
  | 'comments'
  | 'attachments'
  | 'stores'
  | 'storeLocations'
  | 'activities'
  | 'conversations'
  | 'notifications';

export type { CollectionName };

/** A field's write: stamp `t` (HLC string) and `c`, the writer's per-document counter. */
export interface WireField {
  /** Encoded value (dates as `{"$date": iso}`). Absent when `x` is set. */
  v?: unknown;
  /** The field was removed. */
  x?: 1;
  t: string;
  c: number;
  /**
   * Keyed arrays (`materials`, `steps`) from a peer that merges per element: element
   * stamps by `_id`; sub-field values are in `v`. A peer that does not know `e`
   * ignores it and merges the array as one value by `t`, which stays meaningful.
   */
  e?: Record<string, WireElem>;
  /** Keyed arrays: the order register (see `keyed.ts`). */
  o?: WireOrder;
}

/** One element of a keyed array: when it was added, its sub-field stamps, its tombstone. */
export interface WireElem {
  a: string;
  f: Record<string, { t: string; c: number; x?: 1 }>;
  d?: WireTombstone;
}

export interface WireOrder {
  t: string;
  c: number;
  ids: string[];
}

export interface WireTombstone {
  t: string;
  c: number;
}

export interface WireDoc {
  coll: ReplicatedCollection;
  id: string;
  /** `u:<userId>` or `p:<projectId>`. */
  scope: string;
  /** Live fields only; fields older than the tombstone are not sent. */
  fields: Record<string, WireField>;
  /** Version vector: highest per-document counter seen from each node. */
  vv: Record<string, number>;
  del?: WireTombstone;
}

/**
 * A document's identity and version vector, without its content. Peers exchange these
 * first so a document one side already has is never sent again (see `headersFirst`).
 */
export interface WireHeader {
  coll: ReplicatedCollection;
  id: string;
  vv: Record<string, number>;
  del?: WireTombstone;
}

export const PROTOCOL_VERSION = 1;

export interface HelloRequest {
  protocol: number;
  nodeId: string;
  epoch: string;
}

export interface HelloResponse {
  protocol: number;
  nodeId: string;
  epoch: string;
  role: 'hub' | 'device';
  /** Authenticated principal on the hub, when there is one. */
  userId?: string;
}

export interface PullRequest {
  /** Requester's node id, so the server can skip documents that came from it. */
  from: string;
  /** Server-side change sequence already received. */
  cursor: number;
  limit: number;
  /** Scope signature the cursor was issued under; a mismatch restarts from 0. */
  sig?: string;
  /** Answer with `headers` only (no content). A peer that ignores this sends `docs`. */
  headersOnly?: boolean;
  /** Instead of a cursor page, send exactly these documents (the ones `headers` said were needed). */
  ids?: Array<{ coll: ReplicatedCollection; id: string }>;
  /**
   * Acknowledgement only: the requester has applied everything up to `cursor` and its
   * meta epoch is `epoch`. The server records that as its own push progress toward the
   * requester, so its next round does not offer the same documents back. Answered with
   * an empty page. Ignored when the server has an authorizer (scoped peers).
   */
  ack?: { epoch: string };
}

export interface PullResponse {
  docs: WireDoc[];
  /** Cursor to send next time. */
  next: number;
  more: boolean;
  /** Signature of the scopes this response covers. Send it back with the next pull. */
  sig: string;
  /** Present instead of `docs` content when the request was `headersOnly`. */
  headers?: WireHeader[];
}

export interface PushRequest {
  from: string;
  docs: WireDoc[];
  /**
   * More batches of the same push follow. The receiver defers its derived-field
   * recomputation to the last batch instead of rebuilding project rollups once per
   * batch, which would make a large initial sync quadratic.
   */
  more?: boolean;
  /**
   * Offer only: `docs` is empty and `offer` lists what the sender would push. The
   * receiver answers with `need`; the sender then pushes just those. A receiver that
   * does not know offers applies nothing and returns no `need`, and the sender
   * falls back to a plain push.
   */
  offer?: WireHeader[];
  /**
   * Last batch of a push: the receiver now holds everything of the sender's up to
   * `seq` (sender's sequence space, sender's meta `epoch`), so it can advance its own
   * pull cursor at the sender. Only sent when nothing in the push was rejected.
   */
  through?: { seq: number; epoch: string };
}

export interface PushRejection {
  coll: string;
  id: string;
  reason: string;
}

export interface PushResponse {
  accepted: number;
  rejected: PushRejection[];
  /** For an offer: `coll:id` of the documents the receiver wants. */
  need?: string[];
}

/**
 * How two peers talk. Implemented by HTTP (cloud hub), loopback (tests, in-process)
 * and, in Phase 3, Wi-Fi and Bluetooth tunnels. A transport only moves JSON.
 */
export interface SyncTransport {
  readonly kind: string;
  hello(req: HelloRequest): Promise<HelloResponse>;
  pull(req: PullRequest): Promise<PullResponse>;
  push(req: PushRequest): Promise<PushResponse>;
  close?(): Promise<void>;
}

/** Decides what a given peer may read and write. Omitted for fully trusted peers. */
export interface SyncAuthorizer {
  /** Scopes the peer may pull. */
  readableScopes(): Promise<Set<string>>;
  /** `null` to allow, otherwise a reason. `existing` is the receiver's current doc. */
  checkWrite(
    incoming: WireDoc,
    existing: Record<string, unknown> | null,
    changedFields: string[],
    /** The encoded value a changed field will have after the merge (both sides' items for a keyed array). */
    mergedValue?: (field: string) => unknown
  ): Promise<string | null>;
  /** Principal reported in `hello`. */
  userId?: string;
}

export interface ConflictRecord {
  coll: ReplicatedCollection;
  id: string;
  /** Top-level field, or `array.<elementId>.<subField>` for a keyed-array element. */
  field: string;
  kept: { t: string; value: unknown };
  discarded: { t: string; value: unknown };
}

export interface SyncResult {
  peerId: string;
  pulled: number;
  pushed: number;
  /** Documents the peer refused. */
  rejected: PushRejection[];
  conflicts: number;
  rounds: number;
  durationMs: number;
  /** Traffic in this round, as seen by the side that ran it. */
  traffic: SyncTraffic;
}

/** Documents and headers moved, and documents received that changed nothing. */
export interface SyncTraffic {
  docsSent: number;
  docsReceived: number;
  headersSent: number;
  headersReceived: number;
  /** Documents received that applied as a no-op: the receiver already had them. */
  duplicates: number;
}

export interface PeerStatus {
  peerId: string;
  epoch: string;
  /** Last local `seq` pushed to the peer. */
  pushedSeq: number;
  /** Last peer `seq` pulled from it. */
  pulledSeq: number;
  lastSyncedAt?: string;
  pendingChanges: number;
}

export interface SyncStatus {
  nodeId: string;
  role: 'hub' | 'device';
  /** Local changes not yet captured plus captured but not yet pushed to every known peer. */
  pendingChanges: number;
  lastSyncedAt?: string;
  documents: number;
  tombstones: number;
  peers: PeerStatus[];
  /** Totals since the engine started, both as a client and as a server. */
  traffic: SyncTraffic;
}

export type SyncLogEntry =
  | { at: string; kind: 'conflict'; peerId: string; conflict: ConflictRecord }
  | { at: string; kind: 'rejected'; peerId: string; rejection: PushRejection }
  | { at: string; kind: 'sync'; peerId: string; pulled: number; pushed: number };
