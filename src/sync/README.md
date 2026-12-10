# src/sync — application-level sync engine (Phase 2)

Status: implemented and tested (see `tests/sync-*.test.ts`, `docs/perf/phase2.md`).
The interface below was committed first so Phase 1 (`src/local/`) and Phase 3 (LAN/BLE
transports) could code against it. Branch: `worktree-agent-afd3ddba006404c04`.

This does **not** depend on KDB peer sync or its multi-namespace runtime. It sits on
the backend-agnostic `DataStore` (`src/data`), works over Mongo, KDB or the in-memory
store, and treats the cloud as one more peer.

## Model

* Every device/process has a **node id** (`SyncEngine.nodeId`, persisted in the meta
  store) and a **hybrid logical clock** (`HLC`, `clock.ts`). Timestamps are strings
  `wall(15 digits)-counter(hex 6)-nodeId`, so plain string comparison is a total
  order consistent with causality.
* Replicated collections: `tasks projects comments activities conversations
  notifications`. **Never replicated:** `users`, sessions (`mcpSessions`), OAuth
  tokens/codes (`mcp*`, `userOAuthAuthCodes`), `embedding` fields and
  `embeddingJobs`, LLM metrics, `adminAudits`, `feedback*`, `invites`, API keys.
* Each document has a **sync record** (kept beside the data, not inside it): one
  stamp `{t, c}` per top-level field, a per-document version vector `vv`, an optional
  tombstone stamp, a local change sequence `seq` and the `scope` it belongs to
  (`u:<userId>` or `p:<projectId>`).
* **Deletes are tombstones in the sync record.** The `SyncDataStore` wrapper sees
  every `deleteOne/deleteMany/findOneAndDelete` (including cascades) and records a
  tombstone; services keep calling the normal API and the document is still removed
  from the data store, so no read path needs a `deletedAt` filter. **Delete wins**
  over a concurrent edit, whichever is later, and a deleted id stays deleted
  (application ids are never reused). Tombstones are never purged yet (plan Phase 5).
* **Merge** is field level over top-level fields (sub-objects and other arrays such as
  `subtasks`, `tags` are atomic values; keyed arrays are per element, next item). Same field changed on both sides
  (neither side's dot is in the other's `vv`): later HLC wins, the loser is written to the `activities`
  collection (`action: 'sync_conflict'`, `source: 'system'`) and the engine's sync
  log. Derived fields (`percentComplete`, `progressShare`, `trackingRollup`,
  `updatedAt`, `embedding`) are never merged; after a merge they are recomputed by
  the registered `DerivedRecompute` hooks.
* **Keyed arrays merge per element** (`keyed.ts`, shopping plan Phase 8a): a task's
  top-level `materials` and `steps`, whose elements carry a string `_id`. The field's
  record keeps, beside the data, `el[_id]` = one stamp per sub-field, the stamp that
  added the element, and an element tombstone once it is removed; plus `o`, an order
  register (the id sequence last written by a reorder, LWW). Element stamps are dots of
  the document's counter, so the same three-way rule applies one level down:
  different elements, or different sub-fields of one element, both survive; the same
  sub-field changed on both sides is won by the later HLC and the loser is a
  `sync_conflict` with `field: "materials.<_id>.<subField>"`; an element deleted on
  one side stays deleted however late the other side's edit (delete wins, no
  conflict). Order: the order register's live ids, then concurrent additions by
  (added stamp, `_id`); an append or a removal is not a reorder, so concurrent appends
  never contend. The field-level `{t, c}` is kept too (the later of both sides), and a
  receiver whose merge yields a value neither side had mints a fresh field stamp, so the
  stamp always names one value (needed for older peers, below). Derived fields
  (shopping `percentComplete`, project `trackingRollup`) are recomputed after the merge
  like any other.
  * **Wire / older peers.** A keyed array still travels as the whole value `v` with the
    field stamp `t`; element stamps ride in extra keys `e` / `o` that a pre-8a peer
    ignores (no protocol bump). Such a peer merges the array as one value by `t`, which
    stays correct because `t` changes with every new value. From such a peer
    (no `e`): a write that descends from ours (our field dot is in its `vv`) is diffed
    against our elements (changed sub-fields, new elements, removed elements become
    element writes at its stamp), so it merges per element with everyone else's
    concurrent edits; a write *concurrent* with ours falls back to the whole-field
    rule (later stamp wins, loser logged as a `field: "materials"` conflict).
  * **Persisted meta from before 8a** loads unchanged: `init()` gives such a record
    element stamps at the field's own stamp (deterministic, no new stamp, no `seq`
    bump). An array that is not keyed (an element without a string `_id`, duplicate
    ids) stays atomic.
  * **Not per element: arrays nested in `subtasks`** (a subtask's `materials` /
    `steps`). `subtasks` is itself one atomic field; merging inside it needs subtasks
    to be a keyed array of documents with their own nested keyed arrays (a recursive
    record), which 8a does not do. Concurrent edits to a subtask's list conflict as
    before (logged, not silent).
  * `SyncEngineOptions.keyedArrays: false` behaves like a pre-8a engine (tests use it
    to model older peers).
* **Delta exchange** is cursor based and idempotent: each side keeps, per peer, the
  last `seq` it pushed and the last peer `seq` it pulled. Applying a document twice
  is a no-op. A changed peer `epoch` (its meta was reset) resets the cursors.

## Public API (stable surface for other phases)

```ts
import {
  SyncEngine, SyncDataStore, MemoryMetaStore, HttpSyncTransport,
  LoopbackTransport, DeviceSyncClient, adoptLocalAccount, createSyncRouter,
} from './sync/index.js';

// 1. wrap the store services use
const meta    = new MemoryMetaStore();
const tracked = new SyncDataStore(innerStore, meta);   // implements DataStore
const engine  = new SyncEngine({ store: tracked, meta, role: 'device' /* | 'hub' */ });
await engine.init();

// 2. one sync round with any peer
const result = await engine.syncWith(transport);       // { pulled, pushed, conflicts, ... }
await engine.status();                                 // { nodeId, pendingChanges, lastSyncedAt, peers[] }

// 3. serve a peer (hub route, LAN listener, BLE tunnel all call this)
const svc = engine.service(authorizer);                // SyncService
await svc.hello(req); await svc.pull(peerId, req); await svc.push(peerId, req);
```

### `SyncTransport` — what Phase 3 implements

```ts
interface SyncTransport {
  readonly kind: string;                       // 'http' | 'lan' | 'ble' | 'loopback'
  hello(req: HelloRequest): Promise<HelloResponse>;
  pull(req: PullRequest): Promise<PullResponse>;
  push(req: PushRequest): Promise<PushResponse>;
  close?(): Promise<void>;
}
```
All request/response types are plain JSON (`types.ts`; `WireDoc` carries encoded
values, dates as `{"$date": iso}`), so any framing (HTTP, TLS socket, BLE tunnel) can
carry them unchanged. A LAN/BLE listener is: parse frame -> `engine.service(auth)`
method -> serialise reply. Peers are fully trusting (`authorizer` omitted) only
after pairing; the hub passes `HubAuthorizer` (per-user scope + collaborator roles).

### Cloud hub routes (`createSyncRouter`, mounted at `/api/sync`, behind `requireAuth`)

`POST /hello`, `POST /pull`, `POST /push`, `GET /status`. Scope: the caller's own
`u:` scope plus every project (`p:`) they own or collaborate on. Push is rejected
per document for out-of-scope documents, for `viewer`s, and for role-restricted
changes (`executor` may only change task status/progress fields; `collaborators`
and project structure need owner/manager).

### Device client

`DeviceSyncClient({ engine, hubUrl, getToken })` - `start()/stop()`, `syncNow()`,
`status()` -> `{ state, lastSyncedAt, lastError, pendingChanges, nextRetryAt }`.
Dials out only when a token exists; exponential backoff with jitter on failure.
`adoptLocalAccount(engine, localUserId, accountUserId)` re-owns local documents on
first sign-in.

## Transports

* `src/sync/lan/`: Wi-Fi (pinned mutual TLS, mDNS, QR/six-digit pairing). `docs/sync-lan-transport.md`.
* `src/sync/ble/`: Bluetooth LE (Phase 4): a tunnel (X25519 + Ed25519 signatures from the existing pairing records + ChaCha20-Poly1305) over unpaired GATT links, a `BleTransport`, a `TransportSelector` that prefers Wi-Fi, a simulated radio and a JSON bridge to the Mac app's CoreBluetooth. `docs/sync-ble-transport.md`, measurements in `docs/perf/phase4.md`. **Never run on a real radio.**
* `LanSyncCoordinator` (`lan/rpc.ts`) runs the engine over any `PeerLinkTransport`, including the selector; `shouldInitiate` lets only one end start the round on a scarce link.

## Photo bytes (`blobs.ts`, shopping plan Phase 8b)

`attachments` documents replicate like any other; their image bytes move by content hash
after a round: `blobNeed` / `blobGet` / `blobPut` over `LinkRpc` (Wi-Fi: full and
thumbnail; Bluetooth: thumbnails only), and `/api/sync/blobs/*` on the hub
(`DeviceSyncClient({ blobs })`). `BlobStore` serves only live photos in the caller's
readable scopes, checks the hash, sniffs the type and refuses bytes that stripping would
change (they still carry metadata), stores only under documents that reference the hash, and
keeps a bounded cache for bytes that overtake their document. Limits: the upload sizes,
64 refs per request, 12 MB per answer.

## Files

`clock.ts` HLC · `codec.ts` value encoding/hash · `policy.ts` what replicates ·
`meta.ts` sync records · `tracker.ts` `SyncDataStore` · `merge.ts` three-way field
merge · `keyed.ts` per-element merge of keyed arrays · `engine.ts` capture/apply/delta · `transport.ts` · `hub.ts` · `client.ts` ·
`adopt.ts` · `derived.ts` · `blobs.ts` photo bytes by sha256.

## Wiring

* Cloud: `QTASK_SYNC_HUB=true` makes `connectData()` wrap the store with
  `SyncDataStore` and register the hub engine; `/api/sync/*` is mounted in
  `src/app.ts`. `QTASK_SYNC_META_PATH=/path/meta.json` persists the sync records
  (debounced atomic JSON snapshot); without it a restart re-baselines every document.
* Device (local mode): **wired** in `src/local/sync.ts` (see `src/local/README.md`, "Device sync").
  The recipe it follows: build `MemoryMetaStore`/`FileMetaPersistence.open(path)`,
  `new SyncDataStore(localStore, meta)` and hand **that** store to the services, then
  `new SyncEngine({store, meta, role: 'device', derived: createDefaultDerived()})`,
  `await engine.init()` (baselines existing local data), and a `DeviceSyncClient`.
  On sign-in call `adoptLocalAccount(engine, localUserId, accountUserId)` once, then
  `client.syncNow()`.
* `SyncResult.conflicts` counts conflicts found while *applying pulled* documents;
  conflicts the hub finds while applying a push are in the hub's log and, after the
  next pull, in the device's `activities` (`action: 'sync_conflict'`).

## Service audit (plan 5.3 / 5.5)

| Finding | Where | Handling |
|---|---|---|
| Hard deletes of tasks/comments (incl. cascades) | `taskService` (delete, promote, move-subtask), `projectService.deleteProject`, `commentService`, `conversationService`, `authService` rollback | Captured by `SyncDataStore` -> tombstone in the sync record. No service change was needed; the document is still removed from the store. |
| Staged agent proposals deleted on rollback/expiry | `stagingService` | Docs with `staging` set are never replicated and leave no tombstone; they replicate once committed. |
| Derived fields | `percentComplete` (tasks, projects), project `status`, `trackingRollup` | Excluded from stamps; recomputed after merge by `DerivedRecompute` (`derived.ts`, same pure util functions as the services). |
| `progressShare` | tasks, projects | An input weight, so it **is** replicated (LWW). Only the normalised/effective share is derived, at read time. |
| `$inc sortOrder` on siblings | `taskService.promoteSubtask` | Becomes per-task `sortOrder` LWW edits; concurrent reorders on two devices can leave ties, not lost tasks. Not recomputed. |
| `$push` onto `conversation.messages` | `conversationService.appendMessages` | `messages` is one LWW field, so two devices appending to the same conversation offline keep only the later side (logged as a conflict). Messages have no ids, so a union merge is not possible without a schema change. |
| `$inc attempts`, LLM counters | `embeddingQueue`, `feedbackVisionQueue`, `llmMetrics` | Local-only collections; never replicated. |
| Embeddings | `embedding` on tasks/projects | Never replicated; `afterApply` queues a local rebuild on the receiver. |
| Id collisions offline | ObjectId-shaped ids with a per-process random part | Collision-free for practical purposes; the engine also never trusts an id to be unique across owners (see `HubAuthorizer`). |

## Known limits

* Merge granularity is the top-level field, except the keyed arrays `materials` and
  `steps` of a task (per element). Other arrays, including those nested in `subtasks`,
  conflict as a whole; the later side wins and the loser is logged.
* Executors may not change `materials` through the hub (`EXECUTOR_TASK_FIELDS`), so an
  executor's offline check-offs are rejected on push; online they use the per-item
  endpoints. Letting them through needs the authorizer to look at element sub-fields
  (`MergeOutcome.conflicts` / `arrays` carry the element ids; the changed sub-fields
  are not exposed yet).
* Per-element stamps cost sync-record space on list-heavy tasks: about 8.5 KB per task
  with a 20-item list against about 1 KB with one stamp per array
  (`node --expose-gc --import tsx tests/perf/keyedPerf.ts`); tasks with empty
  `steps`/`materials` cost about 70 B more than before. Stamps are full HLC strings per
  sub-field; a compact encoding (stamp table per record) would cut most of it.
* Element tombstones, like document tombstones, are never purged. A local whole-array
  save that brings back a deleted element (a stale client) keeps it in the local store
  but it is not replicated.
* A rejected push (role violation) leaves the change on the device; the device sees it
  in `SyncResult.rejected` and the log, but nothing reverts it.
* Tasks moved out of a shared project are not removed from collaborators' devices.
* Sync records are in memory plus a JSON snapshot; the hub without
  `QTASK_SYNC_META_PATH` loses cursors and stamps on restart.
* `updatedAt` is not replicated (the backend stamps it on write); sync keeps its own
  `ut` per record.

## Duplicate-transfer controls

`syncWith(transport, { headersFirst, shareProgress })`:
- `headersFirst` exchanges version vectors before content.
- `shareProgress` acks pull progress and sends `through` with the last push batch, for fully trusted peers only.

The engine also keeps an in-flight set, so concurrent rounds never fetch the same document twice. `SyncResult.traffic` and `status().traffic` count documents, headers and duplicates. The LAN/Bluetooth coordinator turns all of this on, and by default lets only the lower id start a round. See `docs/sync-duplicate-transfer-tasks.md`.
