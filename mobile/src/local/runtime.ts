/**
 * Offline mode on the phone: the device's own database, the sync engine on top of it, the
 * cloud as one peer and nearby devices over Bluetooth as others. The phone counterpart of
 * the Mac's src/local/sync.ts, built from the same server modules:
 *
 *   LocalApi ─► SyncDataStore (tracks writes) ─► MemoryDataStore ─► KDB (Go core, on device)
 *                    │
 *               SyncEngine (role device; records in KDB via the fs shim)
 *                    │
 *   DeviceSyncClient ── HttpSyncTransport ─► cloud hub /api/sync (multi-user: HubAuthorizer)
 *   LanSyncCoordinator ── BleTransport ── BridgeRadio ─► CoreBluetoothRadio (Swift)
 *
 * Who a peer is (src/local/owner.ts rules, extended for people sharing projects):
 *   same owner                 → fully trusted, everything syncs (two devices of one person)
 *   local + account X          → the local side adopts X (my phone before I signed in)
 *   account X + account Y      → SHARED MODE: only projects both people belong to, and only
 *                                what each one's role allows (the cloud's own HubAuthorizer,
 *                                run on the phone against the phone's copy of the project)
 * In shared mode each side only *pushes*; the receiver decides with the authorizer, so a
 * peer can never write into a project it is not a member of, and nothing outside the
 * shared projects ever leaves the device. A peer's account is pinned on first contact
 * after pairing; a later different claim is refused.
 */

import { BlobStore, isBlobTransport, type BlobTransport } from '@qtask/server/sync/blobs';
import { adoptLocalAccount } from '@qtask/server/sync/adopt';
import { DeviceSyncClient, type ClientStatus } from '@qtask/server/sync/client';
import { createDefaultDerived } from '@qtask/server/sync/derived';
import { SyncEngine } from '@qtask/server/sync/engine';
import { HubAuthorizer } from '@qtask/server/sync/authorizer';
import { FileMetaPersistence, type MemoryMetaStore } from '@qtask/server/sync/meta';
import { SyncDataStore } from '@qtask/server/sync/tracker';
import { HttpSyncTransport } from '@qtask/server/sync/transport';
import type {
  HelloRequest,
  HelloResponse,
  PullRequest,
  PullResponse,
  PushRequest,
  SyncResult,
  SyncTransport,
} from '@qtask/server/sync/types';
import { PeerStore, type DeviceIdentity, type DeviceInfo, type PairedPeer } from '@qtask/server/sync/lan/identity';
import { LanSyncCoordinator, type SyncServiceLike } from '@qtask/server/sync/lan/rpc';
import { BleTransport, type PairableDevice } from '@qtask/server/sync/ble/transport';
import { BridgeRadio } from '@qtask/server/sync/ble/bridge';
import type { SyncPeerLink } from '@qtask/server/sync/transport-contract';
import {
  LOCAL_OWNER_ID,
  defaultProjectIdFor,
  installOwnerUser,
  ownerDecision,
} from '@qtask/server/local/owner';
import type { Doc } from '@qtask/server/data/types';
import { bleBridge, deviceName, kdb } from '../../modules/qtask-native';
import { bindFsToKdb, readJsonFile, writeJsonFile } from './kdbFs';
import { loadOrCreatePhoneIdentity } from './identity';
import { withLock } from './lock';
import { PersistentStore } from './persistentStore';
import { photoStorage } from './photoStorage';

export interface OwnerState {
  ownerId: string;
  account?: { hubUrl: string; email?: string; userId: string };
}

export interface SyncEvent {
  at: string;
  kind: 'sync' | 'error' | 'paired' | 'unpaired' | 'pairing' | 'owner' | 'cloud' | 'bluetooth';
  message: string;
  peerName?: string;
}

export interface PairingState {
  id: number;
  role: 'inviter' | 'joiner';
  phase: 'waiting' | 'scanning' | 'choose' | 'connecting' | 'confirm' | 'paired' | 'failed' | 'cancelled';
  nearby?: PairableDevice[];
  sas?: string;
  peerName?: string;
  expiresAt?: string;
  error?: string;
}

export interface PeerView {
  nodeId: string;
  name: string;
  pairedAt: string;
  connected: boolean;
  /** 'trusted' (same account) or 'shared' (another person: shared projects only). */
  trust: 'trusted' | 'shared' | 'unknown';
  lastSyncedAt?: string;
  lastError?: string;
}

export interface OfflineStatus {
  ready: boolean;
  nodeId: string;
  deviceName: string;
  ownerId: string;
  signedIn: boolean;
  pendingChanges: number;
  documents: number;
  cloud: { state: ClientStatus['state'] | 'off'; lastSyncedAt?: string; lastError?: string; hubUrl?: string };
  bluetooth: { enabled: boolean; radio: string };
  peers: PeerView[];
  pairing: PairingState | null;
  events: SyncEvent[];
}

/** Name the server and the phone give a user's first project. */
const DEFAULT_PROJECT_NAME = 'Project One';
const SYNC_DIR = 'sync';
const OWNER_FILE = `${SYNC_DIR}/owner.json`;
const SETTINGS_FILE = `${SYNC_DIR}/settings.json`;
const PEER_OWNERS_FILE = `${SYNC_DIR}/peer-owners.json`;
const WRITE_DEBOUNCE_MS = 400;
/** Photo bytes per request: base64 in JSON, so kept well below what a phone's JS heap minds. */
const PHOTO_BATCH_BYTES = 4 * 1024 * 1024;
const PHOTO_SWEEP_DELAY_MS = 5_000;

class OfflineRuntime {
  private persistent = new PersistentStore();
  tracked!: SyncDataStore;
  engine!: SyncEngine;
  private meta!: MemoryMetaStore;
  private persistence!: FileMetaPersistence;
  private identity!: DeviceIdentity;
  private peers!: PeerStore;
  owner: OwnerState = { ownerId: LOCAL_OWNER_ID };
  private settings: { bluetooth?: boolean } = {};
  private peerOwners: Record<string, string> = {};
  /** Photo bytes, exchanged by sha256 with the server and paired devices. */
  private blobs!: BlobStore;
  private sweepTimer?: ReturnType<typeof setTimeout>;
  private cloud?: DeviceSyncClient;
  private cloudStatus?: ClientStatus;
  private cloudHub?: string;
  private getToken: () => string | undefined | Promise<string | undefined> = () => undefined;
  private radio?: BridgeRadio;
  private ble?: BleTransport;
  private coordinator?: LanSyncCoordinator;
  private unsubscribeBridge?: () => void;
  private bleOn = false;
  private pairing: PairingState | null = null;
  private pairingSeq = 0;
  private pairingCancel?: () => void;
  private pendingSas?: (ok: boolean) => void;
  private events: SyncEvent[] = [];
  private peerRuntime = new Map<string, { lastSyncedAt?: string; lastError?: string }>();
  private writeTimer?: ReturnType<typeof setTimeout>;
  private ownerLock: Promise<unknown> = Promise.resolve();
  private listeners = new Set<() => void>();
  private starting?: Promise<void>;
  ready = false;
  /** Bumped when data changed underneath the UI (a sync applied something, the owner changed). */
  revision = 0;

  // --- lifecycle --------------------------------------------------------------------------------

  start(): Promise<void> {
    this.starting ??= this.doStart();
    return this.starting;
  }

  private async doStart(): Promise<void> {
    await kdb.open();
    await bindFsToKdb();
    const inner = await this.persistent.load();
    this.identity = await loadOrCreatePhoneIdentity(deviceName());
    this.peers = await PeerStore.open(this.identity, SYNC_DIR);
    this.owner = (await readJsonFile<OwnerState>(OWNER_FILE)) ?? { ownerId: LOCAL_OWNER_ID };
    this.settings = (await readJsonFile<{ bluetooth?: boolean }>(SETTINGS_FILE)) ?? {};
    this.peerOwners = (await readJsonFile<Record<string, string>>(PEER_OWNERS_FILE)) ?? {};
    const opened = await FileMetaPersistence.open(`${SYNC_DIR}/meta.json`, {
      nodeId: this.identity.info.nodeId,
      debounceMs: 500,
    });
    this.meta = opened.meta;
    this.persistence = opened.persistence;
    this.tracked = new SyncDataStore(inner, this.meta);
    this.engine = new SyncEngine({
      store: this.tracked,
      meta: this.meta,
      role: 'device',
      derived: createDefaultDerived(),
      afterApply: async (touched) => {
        if (touched.length === 0) return;
        if (touched.some((t) => t.coll === 'attachments')) this.schedulePhotoSweep();
        this.bump();
        // Relay: what came from a peer goes on to the cloud, and the other way round.
        this.cloud?.notifyLocalChange();
        this.scheduleRound();
      },
    });
    this.blobs = new BlobStore({ engine: this.engine, storage: photoStorage, limits: { maxBatchBytes: PHOTO_BATCH_BYTES } });
    await this.engine.init();
    await installOwnerUser(this.tracked, this.owner.ownerId);
    await this.persistence.flush();
    this.meta.setDirtyListener(() => this.onLocalWrite());
    this.peers.onChange(() => this.notify());
    this.ready = true;
    this.schedulePhotoSweep();
    if (this.settings.bluetooth) await this.setBluetooth(true, false).catch((e) => this.error(e));
    this.notify();
  }

  /** Persists everything (records and documents) before anything is told to a peer. */
  private async durable(): Promise<void> {
    await this.persistent.flush();
    await this.persistence.flushIfChanged();
  }

  /** Frees the files of photos that were deleted here or on another device. */
  private schedulePhotoSweep(): void {
    if (this.sweepTimer) return;
    this.sweepTimer = setTimeout(() => {
      this.sweepTimer = undefined;
      void withLock('photo-files', async () => {
        const keep = new Set<string>();
        for (const doc of await this.tracked.collection('attachments').find({})) {
          for (const key of [doc.storageKey, doc.thumbKey]) if (typeof key === 'string') keep.add(key);
        }
        await photoStorage.sweep(keep);
      }).catch((e) => this.error(e));
    }, PHOTO_SWEEP_DELAY_MS);
  }

  // --- subscriptions ----------------------------------------------------------------------------

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private notify(): void {
    for (const fn of [...this.listeners]) fn();
  }

  private bump(): void {
    this.revision += 1;
    this.notify();
  }

  private event(e: Omit<SyncEvent, 'at'>): void {
    this.events.unshift({ at: new Date().toISOString(), ...e });
    if (this.events.length > 100) this.events.length = 100;
    this.notify();
  }

  private error(e: unknown): void {
    this.event({ kind: 'error', message: (e as Error)?.message ?? String(e) });
  }

  // --- owner ------------------------------------------------------------------------------------

  get ownerId(): string {
    return this.owner.ownerId;
  }

  private adoptOwner(ownerId: string, account: OwnerState['account'] | undefined, reason: 'peer' | 'cloud'): Promise<void> {
    const run = this.ownerLock.then(async () => {
      const previous = this.owner.ownerId;
      if (previous !== ownerId) {
        await this.dropUnusedDefaultProject(previous);
        const result = await adoptLocalAccount(this.engine, previous, ownerId);
        await installOwnerUser(this.tracked, ownerId, [previous]);
        // Item memory never syncs, so it is not part of the re-owning above.
        await this.tracked.collection('itemMemories').updateMany({ userId: previous }, { $set: { userId: ownerId } });
        this.event({
          kind: 'owner',
          message:
            reason === 'cloud'
              ? `Signed in: ${result.total} item(s) now belong to the account`
              : `Joined the account of a paired device: ${result.total} item(s) re-owned`,
        });
      }
      this.owner = { ownerId, ...(account ?? this.owner.account ? { account: account ?? this.owner.account } : {}) };
      await writeJsonFile(OWNER_FILE, this.owner);
      await this.durable();
      this.bump();
    });
    this.ownerLock = run.catch(() => undefined);
    return run;
  }

  /**
   * The device made a "Project One" for its local owner the first time the list was shown. If
   * nothing was put in it, it is dropped before adopting an account, so the account's own
   * default project is the only one instead of the user seeing two.
   */
  private async dropUnusedDefaultProject(previousOwner: string): Promise<void> {
    const id = defaultProjectIdFor(previousOwner);
    const project = await this.tracked.collection('projects').findById(id);
    if (!project || project.name !== DEFAULT_PROJECT_NAME) return;
    if (await this.tracked.collection('tasks').findOne({ projectIds: id })) return;
    if (await this.tracked.collection('projects').findOne({ parentId: id })) return;
    await this.tracked.collection('projects').deleteOne({ _id: id });
  }

  // --- cloud ------------------------------------------------------------------------------------

  /**
   * Signs this device in to the account the app is logged in as: adopts it (local data is
   * re-owned to the account) and starts syncing with the server's hub. Throws when the
   * server has no sync hub; the app then stays an online-only client.
   */
  async connectCloud(hubUrl: string, getToken: () => string | undefined | Promise<string | undefined>, email?: string): Promise<void> {
    await this.start();
    const base = hubUrl.replace(/\/+$/, '');
    this.getToken = getToken;
    const probe = new HttpSyncTransport({ baseUrl: base, getToken });
    const hello = await probe.hello({ protocol: 1, nodeId: this.engine.nodeId, epoch: this.meta.epoch });
    if (!hello.userId) throw new Error('The server did not identify the account');
    const decision = ownerDecision(this.owner.ownerId, hello.userId);
    if (decision === 'refuse' || decision === 'keep') {
      throw new Error('This device holds another account’s data. Sign out and reset offline data first.');
    }
    await this.adoptOwner(hello.userId, { hubUrl: base, email, userId: hello.userId }, 'cloud');
    if (this.cloud && this.cloudHub === base) {
      void this.cloud.syncNow();
      return;
    }
    this.cloud?.stop();
    this.cloudHub = base;
    const transport = this.persistingTransport(new HttpSyncTransport({ baseUrl: base, getToken: () => this.getToken() }));
    this.cloud = new DeviceSyncClient({
      engine: this.engine,
      transport,
      getToken: () => this.getToken(),
      debounceMs: 1_000,
      intervalMs: 30_000,
      blobs: this.blobs,
      onStatus: (s) => {
        // Photos that arrived show without waiting for another document to change.
        if (s.lastBlobs !== this.cloudStatus?.lastBlobs && s.lastBlobs?.fetched) {
          this.revision += 1;
          this.event({ kind: 'sync', message: `Server: ${s.lastBlobs.fetched} photo file(s) in` });
        }
        const before = this.cloudStatus?.lastSyncedAt;
        this.cloudStatus = s;
        if (s.lastSyncedAt && s.lastSyncedAt !== before && s.lastResult) {
          void this.persistence.flushIfChanged().catch(() => undefined);
          if (s.lastResult.pulled || s.lastResult.pushed || s.lastResult.conflicts) {
            this.event({ kind: 'sync', message: `Server: ${s.lastResult.pulled} in, ${s.lastResult.pushed} out` });
          }
        }
        this.notify();
      },
    });
    this.cloud.start();
    this.event({ kind: 'cloud', message: `Syncing with ${base}` });
  }

  /** Stops talking to the server. The data stays on the device, owned by the account. */
  disconnectCloud(): void {
    this.cloud?.stop();
    this.cloud = undefined;
    this.cloudStatus = undefined;
    this.cloudHub = undefined;
    this.getToken = () => undefined;
    this.notify();
  }

  // --- rounds -----------------------------------------------------------------------------------

  private onLocalWrite(): void {
    this.cloud?.notifyLocalChange();
    this.scheduleRound();
    this.notify();
  }

  private scheduleRound(): void {
    if (!this.coordinator || this.writeTimer) return;
    this.writeTimer = setTimeout(() => {
      this.writeTimer = undefined;
      void this.coordinator?.syncNow().catch(() => undefined);
    }, WRITE_DEBOUNCE_MS);
  }

  async syncNow(): Promise<void> {
    await Promise.allSettled([this.coordinator?.syncNow(), this.cloud?.syncNow()]);
  }

  /** Writes changes to the store and then to KDB; for the local API after each change. */
  async flushWrites(): Promise<void> {
    await this.persistent.flush();
  }

  // --- peers: trust -----------------------------------------------------------------------------

  /** How far a paired peer is trusted, from the owner it reported. */
  private trustOf(peerId: string): 'trusted' | 'shared' | 'unknown' {
    const theirs = this.peerOwners[peerId];
    if (!theirs) return 'unknown';
    const d = ownerDecision(this.owner.ownerId, theirs);
    return d === 'refuse' ? 'shared' : 'trusted';
  }

  /** Learns (or checks) a peer's owner from its hello, adopting it when this device is still local. */
  private async reconcilePeerOwner(peerId: string, theirs: string | undefined): Promise<void> {
    if (!theirs || !/^[0-9a-f]{24}$/.test(theirs)) throw new Error('the other device did not say whose it is');
    const pinned = this.peerOwners[peerId];
    if (pinned && pinned !== theirs && pinned !== LOCAL_OWNER_ID) {
      throw new Error('the other device now claims a different account; unpair and pair it again');
    }
    if (pinned !== theirs) {
      this.peerOwners[peerId] = theirs;
      await writeJsonFile(PEER_OWNERS_FILE, this.peerOwners);
    }
    const decision = ownerDecision(this.owner.ownerId, theirs);
    if (decision === 'adopt') await this.adoptOwner(theirs, undefined, 'peer');
  }

  /** The photos a peer may see: all for this account's devices, shared projects' for another person. */
  private async photoScopes(peerId: string): Promise<Set<string> | null> {
    const trust = this.trustOf(peerId);
    if (trust === 'trusted') return null;
    if (trust === 'unknown') return new Set();
    const scopes = await this.authorizerFor(peerId)!.readableScopes();
    return new Set([...scopes].filter((s) => s.startsWith('p:')));
  }

  private authorizerFor(peerId: string): HubAuthorizer | undefined {
    if (this.trustOf(peerId) !== 'shared') return undefined;
    return new HubAuthorizer(this.tracked, this.peerOwners[peerId]!);
  }

  /**
   * Answers one peer: owners in hello, and the shared-projects rule for another person's
   * device. Who is asking is the link's authenticated peer; a request naming another device
   * is refused, or it would be answered with that device's trust.
   */
  private service(link: SyncPeerLink): SyncServiceLike {
    const base = this.engine.service();
    const { peerId } = link;
    const forPeer = (claimed: string) => {
      if (claimed !== peerId) throw new Error('the request names a different device');
      // Whose device it is comes with its hello; until then it gets nothing.
      if (this.trustOf(peerId) === 'unknown') throw new Error('the other device did not say whose it is');
      const auth = this.authorizerFor(peerId);
      return auth ? this.engine.service(auth) : base;
    };
    return {
      hello: async (req: HelloRequest) => {
        if (req.nodeId !== peerId) throw new Error('the request names a different device');
        await this.reconcilePeerOwner(req.nodeId, (req as HelloRequest & { owner?: string }).owner);
        return { ...(await forPeer(req.nodeId).hello(req)), owner: this.owner.ownerId } as HelloResponse;
      },
      pull: async (req: PullRequest) => {
        const res = await forPeer(req.from).pull(req);
        await this.durable();
        return res;
      },
      push: async (req: PushRequest) => forPeer(req.from).push(req),
    };
  }

  /** The client side of a link: owners in hello; with another person, push only, shared scopes only. */
  private clientTransport(inner: SyncTransport, link: SyncPeerLink): SyncTransport {
    const peerId = link.peerId;
    return {
      kind: inner.kind,
      hello: async (req) => {
        const res = await inner.hello({ ...req, owner: this.owner.ownerId } as HelloRequest);
        await this.reconcilePeerOwner(peerId, (res as HelloResponse & { owner?: string }).owner);
        return res;
      },
      pull: async (req): Promise<PullResponse> => {
        // Another person's device: nothing is taken from it by pulling. It pushes to us,
        // and our service checks every document of that push with the authorizer.
        if (this.trustOf(peerId) === 'shared') {
          return { docs: [], next: req.cursor, more: false, sig: req.sig ?? '', ...(req.headersOnly ? { headers: [] } : {}) };
        }
        return inner.pull(req);
      },
      push: async (req) => {
        await this.durable();
        const auth = this.authorizerFor(peerId);
        if (!auth) return inner.push(req);
        // Only documents of projects the other person belongs to leave this device.
        const scopes = await auth.readableScopes();
        const filtered: PushRequest = {
          ...req,
          docs: req.docs.filter((d) => scopes.has(d.scope) && d.scope.startsWith('p:')),
          ...(req.offer ? { offer: req.offer.filter((h) => this.scopeOf(h.coll, h.id, scopes)) } : {}),
        };
        delete filtered.through;
        if (!filtered.docs.length && !(filtered.offer && filtered.offer.length) && (req.docs.length || req.offer?.length)) {
          return { accepted: 0, rejected: [], ...(req.offer ? { need: [] } : {}) };
        }
        return inner.push(filtered);
      },
      close: inner.close ? () => inner.close!() : undefined,
    };
  }

  private scopeOf(coll: string, id: string, allowed: Set<string>): boolean {
    const rec = this.meta.get(`${coll}:${id}`);
    return Boolean(rec && allowed.has(rec.scope) && rec.scope.startsWith('p:'));
  }

  // --- Bluetooth --------------------------------------------------------------------------------

  async setBluetooth(enabled: boolean, persist = true): Promise<void> {
    await this.start();
    if (persist) {
      this.settings.bluetooth = enabled;
      await writeJsonFile(SETTINGS_FILE, this.settings);
    }
    if (enabled === this.bleOn) return;
    this.bleOn = enabled;
    if (enabled) {
      const radio = new BridgeRadio(null);
      this.unsubscribeBridge = bleBridge.onMessage((m) => radio.feed(m as never));
      radio.attach((msg) => bleBridge.send(msg));
      radio.onState(() => this.notify());
      this.radio = radio;
      this.ble = new BleTransport({ identity: this.identity, peers: this.peers, radio });
      this.coordinator = new LanSyncCoordinator(this.engine, this.ble, {
        headersFirst: true,
        // One initiator per link normally; with another person both ends start a round,
        // because each side only pushes.
        shouldInitiate: (link) => this.trustOf(link.peerId) === 'shared' || this.identity.info.nodeId < link.peerId,
        service: (link) => this.service(link),
        wrapTransport: (rpc, link) => this.clientTransport(rpc, link),
        onResult: (peerId, r) => this.onRoundResult(peerId, r),
        blobs: this.blobs,
        blobScopes: (peerId) => this.photoScopes(peerId),
        onBlobs: (_peerId, r) => {
          if (r.fetched) this.bump();
        },
        onError: (peerId, e) => {
          this.runtimeOf(peerId).lastError = e.message;
          this.event({ kind: 'error', peerName: this.peers.get(peerId)?.name, message: e.message });
        },
      });
      this.ble.onPeerUp(() => this.notify());
      this.ble.onPeerDown(() => this.notify());
      this.coordinator.start();
      await this.ble.start();
      this.event({ kind: 'bluetooth', message: 'Bluetooth sync on' });
    } else {
      this.cancelPairing();
      this.coordinator?.stop();
      await this.ble?.stop();
      this.unsubscribeBridge?.();
      bleBridge.reset();
      this.coordinator = undefined;
      this.ble = undefined;
      this.radio = undefined;
      this.event({ kind: 'bluetooth', message: 'Bluetooth sync off' });
    }
  }

  private runtimeOf(peerId: string) {
    let rt = this.peerRuntime.get(peerId);
    if (!rt) this.peerRuntime.set(peerId, (rt = {}));
    return rt;
  }

  private onRoundResult(peerId: string, r: SyncResult): void {
    const rt = this.runtimeOf(peerId);
    rt.lastSyncedAt = new Date().toISOString();
    rt.lastError = undefined;
    void this.persistence.flushIfChanged().catch(() => undefined);
    if (r.pulled || r.pushed || r.conflicts || r.rejected.length) {
      const name = this.peers.get(peerId)?.name ?? peerId.slice(0, 8);
      this.event({
        kind: 'sync',
        peerName: name,
        message: `${name}: ${r.pulled} in, ${r.pushed} out${r.rejected.length ? `, ${r.rejected.length} not allowed` : ''}`,
      });
    } else this.notify();
  }

  // --- pairing (Bluetooth, six-digit code) ------------------------------------------------------

  private newPairing(state: Omit<PairingState, 'id'>): PairingState {
    this.cancelPairing();
    this.pairing = { id: ++this.pairingSeq, ...state };
    this.notify();
    return this.pairing;
  }

  private confirmSas(id: number) {
    return (sas: string, peer: DeviceInfo): Promise<boolean> =>
      new Promise<boolean>((resolve) => {
        if (!this.pairing || this.pairing.id !== id) return resolve(false);
        Object.assign(this.pairing, { phase: 'confirm', sas, peerName: peer.name });
        const timer = setTimeout(() => finish(false), 120_000);
        const finish = (ok: boolean) => {
          clearTimeout(timer);
          if (this.pendingSas === finish) this.pendingSas = undefined;
          if (this.pairing?.id === id && this.pairing.phase === 'confirm') {
            this.pairing.phase = ok ? 'connecting' : 'failed';
            if (!ok) this.pairing.error = 'The codes were not confirmed';
          }
          this.notify();
          resolve(ok);
        };
        this.pendingSas = finish;
        this.notify();
      });
  }

  private paired(id: number, peer: PairedPeer): void {
    this.event({ kind: 'paired', peerName: peer.name, message: `Paired with ${peer.name}` });
    if (this.pairing?.id === id) Object.assign(this.pairing, { phase: 'paired', peerName: peer.name, sas: undefined });
    this.notify();
  }

  private failed(id: number, e: Error): void {
    if (this.pairing?.id !== id || ['paired', 'cancelled'].includes(this.pairing.phase)) return;
    Object.assign(this.pairing, { phase: 'failed', error: e.message });
    this.notify();
  }

  /** Makes this phone visible for pairing for two minutes. */
  openPairing(): void {
    if (!this.ble || !this.bleOn) throw new Error('Turn on Bluetooth sync first');
    const state = this.newPairing({ role: 'inviter', phase: 'waiting' });
    const inv = this.ble.openPairing({ confirmSas: this.confirmSas(state.id) });
    state.expiresAt = new Date(inv.expiresAt).toISOString();
    this.pairingCancel = inv.cancel;
    inv.result.then((p) => this.paired(state.id, p), (e: Error) => this.failed(state.id, e));
  }

  /** Looks for nearby devices that have a pairing window open. */
  async findNearby(): Promise<void> {
    if (!this.ble || !this.bleOn) throw new Error('Turn on Bluetooth sync first');
    const state = this.newPairing({ role: 'joiner', phase: 'scanning' });
    const found = await this.ble.findPairable(5_000);
    if (this.pairing?.id !== state.id) return;
    Object.assign(state, { phase: 'choose', nearby: found });
    this.notify();
  }

  /** Pairs with a device from `findNearby`; both screens then show the same six digits. */
  pairWith(deviceId: string): void {
    if (!this.ble) throw new Error('Turn on Bluetooth sync first');
    const state = this.pairing?.role === 'joiner' ? this.pairing : this.newPairing({ role: 'joiner', phase: 'connecting' });
    state.phase = 'connecting';
    this.notify();
    this.ble
      .pairWith({ deviceId }, { confirmSas: this.confirmSas(state.id) })
      .then((p) => this.paired(state.id, p), (e: Error) => this.failed(state.id, e));
  }

  confirmPairing(accept: boolean): void {
    this.pendingSas?.(accept);
  }

  cancelPairing(): void {
    this.pairingCancel?.();
    this.pairingCancel = undefined;
    this.pendingSas?.(false);
    if (this.pairing && this.pairing.phase !== 'paired') this.pairing.phase = 'cancelled';
    this.pairing = null;
    this.notify();
  }

  async unpair(nodeId: string): Promise<void> {
    const name = this.peers.get(nodeId)?.name;
    if (await this.peers.remove(nodeId)) {
      delete this.peerOwners[nodeId];
      await writeJsonFile(PEER_OWNERS_FILE, this.peerOwners);
      this.peerRuntime.delete(nodeId);
      this.event({ kind: 'unpaired', peerName: name, message: `Unpaired ${name ?? nodeId.slice(0, 8)}` });
    }
  }

  // --- status -----------------------------------------------------------------------------------

  status(): OfflineStatus {
    const connected = new Set((this.ble?.links() ?? []).map((l) => l.peerId));
    const pending = this.ready ? this.meta.dirtyCount() + this.meta.countSince(null, this.meta.peer(this.cloudPeerId() ?? '')?.pushedSeq ?? 0) : 0;
    return {
      ready: this.ready,
      nodeId: this.identity?.info.nodeId ?? '',
      deviceName: this.identity?.info.name ?? deviceName(),
      ownerId: this.owner.ownerId,
      signedIn: this.owner.ownerId !== LOCAL_OWNER_ID,
      pendingChanges: pending,
      documents: this.ready ? this.meta.size : 0,
      cloud: this.cloud
        ? {
            state: this.cloudStatus?.state ?? 'idle',
            lastSyncedAt: this.cloudStatus?.lastSyncedAt,
            lastError: this.cloudStatus?.lastError,
            hubUrl: this.cloudHub,
          }
        : { state: 'off' },
      bluetooth: { enabled: this.bleOn, radio: this.radio?.state ?? 'off' },
      peers: (this.peers?.list() ?? []).map((p) => ({
        nodeId: p.nodeId,
        name: p.name,
        pairedAt: new Date(p.pairedAt).toISOString(),
        connected: connected.has(p.nodeId),
        trust: this.trustOf(p.nodeId),
        ...this.peerRuntime.get(p.nodeId),
      })),
      pairing: this.pairing ? { ...this.pairing } : null,
      events: this.events.slice(0, 30),
    };
  }

  /** The hub's node id is whichever peer cursor is not a paired device. */
  private cloudPeerId(): string | undefined {
    const paired = new Set((this.peers?.list() ?? []).map((p) => p.nodeId));
    return this.meta.peers().map(([id]) => id).find((id) => !paired.has(id));
  }

  /** Whether a document id in the store belongs to the device owner (for UI hints). */
  isMine(doc: Doc): boolean {
    return doc.userId === this.owner.ownerId;
  }

  private persistingTransport(inner: SyncTransport): SyncTransport {
    const blobs: Partial<BlobTransport> = isBlobTransport(inner)
      ? { blobNeed: (r) => inner.blobNeed(r), blobGet: (r) => inner.blobGet(r), blobPut: (r) => inner.blobPut(r) }
      : {};
    return {
      ...blobs,
      kind: inner.kind,
      hello: (req) => inner.hello(req),
      pull: (req) => inner.pull(req),
      push: async (req) => {
        await this.durable();
        return inner.push(req);
      },
    };
  }
}

export type { OfflineRuntime };

/** The one runtime of this app process. */
export const offline = new OfflineRuntime();
