/**
 * Photo bytes between peers, shopping plan Phase 8b (src/sync/blobs.ts): two devices and a hub,
 * over loopback (hub), a Wi-Fi-kind link and a Bluetooth-kind link (LinkRpc + LanSyncCoordinator).
 */

import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { link, makePeer, type Peer } from './helpers/syncHarness.ts';
import { jpegWithExif, pngWithText, SECRET } from './helpers/testImages.ts';
import { HubAuthorizer } from '../src/sync/hub.ts';
import {
  BlobService,
  BlobStore,
  LoopbackBlobTransport,
  syncBlobs,
  type BlobGetRequest,
  type BlobLimits,
  type BlobPayload,
  type BlobTransport,
} from '../src/sync/blobs.ts';
import { LanSyncCoordinator, LinkRpc } from '../src/sync/lan/rpc.ts';
import type { PeerLinkTransport, SyncPeerLink, TransportKind } from '../src/sync/transport-contract.ts';
import { LocalObjectStorage } from '../src/services/storage/local.ts';
import { stripImageMetadata } from '../src/utils/images.ts';
import type { Doc } from '../src/data/types.ts';

const OWNER = 'u1';
const VIEWER = 'u2';
const STRANGER = 'u3';

const roots: string[] = [];
after(async () => {
  await Promise.all(roots.map((r) => fs.rm(r, { recursive: true, force: true })));
});

interface BlobPeer extends Peer {
  storage: LocalObjectStorage;
  blobs: BlobStore;
}

async function blobPeer(name: string, role: 'hub' | 'device' = 'device', limits: Partial<BlobLimits> = {}): Promise<BlobPeer> {
  const peer = await makePeer(name, { role });
  const root = await fs.mkdtemp(path.join(os.tmpdir(), `qtask-blobs-${name}-`));
  roots.push(root);
  const storage = new LocalObjectStorage(root);
  const blobs = new BlobStore({ engine: peer.engine, storage, limits });
  return { ...peer, storage, blobs };
}

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

/** A photo as the upload path leaves it: stripped bytes, hashes of the stripped bytes. */
function photoBytes(width = 64, height = 48) {
  const full = stripImageMetadata(jpegWithExif(width, height), 'image/jpeg');
  const thumb = stripImageMetadata(jpegWithExif(Math.max(1, width >> 1), Math.max(1, height >> 1)), 'image/jpeg');
  return { full, thumb };
}

/** Seeds a shared project (OWNER, with VIEWER as viewer) and a task on `peer`. */
async function seedProject(peer: BlobPeer): Promise<{ projectId: string; taskId: string }> {
  const project = await peer.store.collection('projects').create({
    userId: OWNER,
    name: 'House',
    collaborators: [{ userId: VIEWER, role: 'viewer' }],
  });
  const projectId = String(project._id);
  const task = await peer.store.collection('tasks').create({
    userId: OWNER,
    projectId,
    projectIds: [projectId],
    title: 'Groceries',
    materials: [],
    steps: [],
    subtasks: [],
  });
  return { projectId, taskId: String(task._id) };
}

/** Adds a photo on `peer` the way the device's upload path does: bytes in storage, then the document. */
async function addPhoto(peer: BlobPeer, taskId: string, bytes = photoBytes(), store = true): Promise<Doc> {
  const id = randomUUID();
  const storageKey = `attachments/${id}.jpg`;
  const thumbKey = `attachments/${id}.thumb.jpg`;
  if (store) {
    await peer.storage.put(storageKey, bytes.full, 'image/jpeg');
    await peer.storage.put(thumbKey, bytes.thumb, 'image/jpeg');
  }
  return peer.store.collection('attachments').create({
    taskId,
    subtaskPath: [],
    role: 'reference',
    storageKey,
    thumbKey,
    contentType: 'image/jpeg',
    width: 64,
    height: 48,
    bytes: bytes.full.length,
    sha256: sha(bytes.full),
    thumbSha256: sha(bytes.thumb),
    createdBy: OWNER,
  });
}

async function bytesOf(peer: BlobPeer, key: string): Promise<Buffer | null> {
  return (await peer.storage.get(key))?.body ?? null;
}

/** The hub's blob service for a user, over a JSON-round-tripping loopback. */
function hubBlobs(hub: BlobPeer, userId: string): LoopbackBlobTransport {
  return new LoopbackBlobTransport(new BlobService(hub.blobs, { authorizer: new HubAuthorizer(hub.store, userId), kind: 'http' }), 'http');
}

/** Documents: device <-> hub as `userId`. */
async function syncDocs(device: Peer, hub: Peer, userId: string) {
  const result = await device.engine.syncWith(link(device, hub, new HubAuthorizer(hub.store, userId)));
  assert.deepEqual(result.rejected, [], 'no document was rejected');
  return result;
}

// --- links for the LAN / Bluetooth tests --------------------------------------------------------

function linkPair(kind: TransportKind, aId: string, bId: string): [SyncPeerLink, SyncPeerLink] {
  const make = (peerId: string): SyncPeerLink & { deliver(m: Uint8Array): void; other?: SyncPeerLink & { deliver(m: Uint8Array): void } } => {
    let handler: ((m: Uint8Array) => void | Promise<void>) | undefined;
    const queue: Uint8Array[] = [];
    const end = {
      peerId,
      peerName: peerId,
      transport: kind,
      other: undefined as (SyncPeerLink & { deliver(m: Uint8Array): void }) | undefined,
      sent: 0,
      async send(message: Uint8Array) {
        const copy = new Uint8Array(message);
        setImmediate(() => end.other!.deliver(copy));
      },
      deliver(m: Uint8Array) {
        if (handler) void handler(m);
        else queue.push(m);
      },
      onMessage(h: (m: Uint8Array) => void | Promise<void>) {
        handler = h;
        for (const m of queue.splice(0)) void h(m);
      },
      onClose() {},
      close() {},
    };
    return end;
  };
  // Each end's peerId names the device at the other end.
  const atA = make(bId);
  const atB = make(aId);
  atA.other = atB;
  atB.other = atA;
  return [atA, atB];
}

class FakeLinks implements PeerLinkTransport {
  private up?: (link: SyncPeerLink) => void;
  constructor(
    readonly kind: TransportKind,
    readonly localId: string
  ) {}
  async start() {}
  async stop() {}
  onPeerUp(handler: (link: SyncPeerLink) => void) {
    this.up = handler;
  }
  onPeerDown() {}
  links() {
    return [];
  }
  connect(link: SyncPeerLink) {
    this.up!(link);
  }
}

/** Two paired devices (`a` initiates) over a link of `kind`, both coordinators running with blobs. */
function pairOver(kind: TransportKind, a: BlobPeer, b: BlobPeer) {
  const [atA, atB] = linkPair(kind, a.name, b.name);
  const ta = new FakeLinks(kind, a.name);
  const tb = new FakeLinks(kind, b.name);
  const results: Array<{ at: string; fetched: number; pushed: number }> = [];
  const errors: Error[] = [];
  const common = { timers: { setTimeout: () => 0 }, onError: (_: string, e: Error) => errors.push(e) };
  const ca = new LanSyncCoordinator(a.engine, ta, { ...common, blobs: a.blobs, onBlobs: (_, r) => results.push({ at: 'a', ...r }) });
  const cb = new LanSyncCoordinator(b.engine, tb, { ...common, blobs: b.blobs, onBlobs: (_, r) => results.push({ at: 'b', ...r }) });
  ca.start();
  cb.start();
  ta.connect(atA);
  tb.connect(atB);
  return { round: () => ca.syncWithPeer(b.name), results, errors, stop: () => (ca.stop(), cb.stop()) };
}

// --------------------------------------------------------------------------------------------------

describe('photo bytes: two devices and a hub', () => {
  it('a device pushes bytes taken offline; the other device fetches what it lacks', async () => {
    const hub = await blobPeer('hub', 'hub');
    const a = await blobPeer('a');
    const b = await blobPeer('b');
    const { taskId } = await seedProject(a);
    const bytes = photoBytes();
    const photo = await addPhoto(a, taskId, bytes);

    await syncDocs(a, hub, OWNER);
    // The hub has the document but not the bytes yet.
    assert.equal(await bytesOf(hub, photo.storageKey as string), null);
    assert.equal((await hub.blobs.missing()).length, 2);

    const pushed = await syncBlobs(a.blobs, hubBlobs(hub, OWNER));
    assert.equal(pushed.pushed, 2, 'image and thumbnail pushed');
    assert.equal(pushed.fetched, 0);
    assert.deepEqual(await bytesOf(hub, photo.storageKey as string), bytes.full);
    assert.deepEqual(await bytesOf(hub, photo.thumbKey as string), bytes.thumb);

    await syncDocs(b, hub, VIEWER);
    assert.deepEqual(
      (await b.blobs.missing()).map((r) => r.variant).sort(),
      ['full', 'thumb'],
      'b knows the photo and lacks its bytes'
    );
    const fetched = await syncBlobs(b.blobs, hubBlobs(hub, VIEWER));
    assert.equal(fetched.fetched, 2);
    assert.deepEqual(fetched.refused, []);
    assert.deepEqual(await bytesOf(b, photo.storageKey as string), bytes.full);
    assert.deepEqual(await bytesOf(b, photo.thumbKey as string), bytes.thumb);
    assert.deepEqual(await b.blobs.missing(), []);

    // A second exchange moves nothing (dedupe by sha256 on both sides).
    const again = await syncBlobs(a.blobs, hubBlobs(hub, OWNER));
    assert.equal(again.pushed + again.fetched, 0);
  });

  it('refuses a user who cannot read the photo, both ways', async () => {
    const hub = await blobPeer('hub', 'hub');
    const a = await blobPeer('a');
    const { taskId } = await seedProject(a);
    const bytes = photoBytes();
    const photo = await addPhoto(a, taskId, bytes);
    await syncDocs(a, hub, OWNER);
    await syncBlobs(a.blobs, hubBlobs(hub, OWNER));

    const stranger = hubBlobs(hub, STRANGER);
    const ref = { sha256: photo.sha256 as string, variant: 'full' as const };
    const got = await stranger.blobGet({ refs: [ref] });
    assert.equal(got.blobs.length, 0);
    assert.deepEqual(got.refused, [{ ...ref, reason: 'not found' }]);
    assert.deepEqual((await stranger.blobNeed({ refs: [ref] })).need, []);

    // Bytes for a photo the stranger cannot see are not stored, even with the right hash.
    const other = photoBytes(40, 30);
    const otherDoc = await addPhoto(a, taskId, other, false);
    await syncDocs(a, hub, OWNER);
    const put = await stranger.blobPut({
      blobs: [{ sha256: otherDoc.sha256 as string, variant: 'full', contentType: 'image/jpeg', data: other.full.toString('base64') }],
    });
    assert.deepEqual(put.stored, []);
    assert.equal(put.rejected[0]?.reason, 'no readable photo references it');
    assert.equal(await bytesOf(hub, otherDoc.storageKey as string), null);

    // The viewer may read it (viewers see photos).
    const viewer = await hubBlobs(hub, VIEWER).blobGet({ refs: [ref] });
    assert.equal(viewer.blobs.length, 1);
  });

  it('rejects bytes that do not match their hash, and bytes that still carry metadata', async () => {
    const a = await blobPeer('a');
    const { taskId } = await seedProject(a);
    const bytes = photoBytes();
    const photo = await addPhoto(a, taskId, bytes, false);

    const tampered = photoBytes(50, 40).full;
    const liar: BlobTransport = {
      kind: 'lan',
      blobNeed: async () => ({ need: [] }),
      blobGet: async (req: BlobGetRequest) => ({
        blobs: req.refs.map((r) => ({ ...r, contentType: 'image/jpeg', data: tampered.toString('base64') })),
        refused: [],
      }),
      blobPut: async () => ({ stored: [], rejected: [] }),
    };
    const result = await syncBlobs(a.blobs, liar);
    assert.equal(result.fetched, 0);
    assert.deepEqual(
      result.rejected.map((r) => r.reason),
      ['hash mismatch', 'hash mismatch']
    );
    assert.equal(await bytesOf(a, photo.storageKey as string), null, 'nothing stored');
    assert.equal(a.blobs.counters.rejected, 2);

    // A photo document whose hash is of unstripped bytes (EXIF with GPS): the right hash, refused anyway.
    const raw = jpegWithExif(20, 10);
    assert.ok(raw.includes(Buffer.from(SECRET)));
    const forged = await a.store.collection('attachments').create({
      ...photo,
      _id: undefined,
      storageKey: `attachments/${randomUUID()}.jpg`,
      thumbKey: `attachments/${randomUUID()}.jpg`,
      sha256: sha(raw),
      thumbSha256: undefined,
    });
    await assert.rejects(
      a.blobs.accept({ sha256: sha(raw), variant: 'full', contentType: 'image/jpeg', data: raw.toString('base64') }, null),
      /carries metadata/
    );
    assert.equal(await bytesOf(a, forged.storageKey as string), null);

    // Not an image at all.
    const text = Buffer.from('hello');
    await assert.rejects(
      a.blobs.accept({ sha256: sha(text), variant: 'full', contentType: 'image/jpeg', data: text.toString('base64') }, null),
      /not an image/
    );
  });

  it('dedupes by sha256: one transfer for two photos of the same bytes, and a local copy where it can', async () => {
    const hub = await blobPeer('hub', 'hub');
    const a = await blobPeer('a');
    const b = await blobPeer('b');
    const { taskId } = await seedProject(a);
    const bytes = photoBytes();
    const first = await addPhoto(a, taskId, bytes);
    const second = await addPhoto(a, taskId, bytes);
    await syncDocs(a, hub, OWNER);

    const hubSide = hubBlobs(hub, OWNER);
    const pushed = await syncBlobs(a.blobs, hubSide);
    assert.equal(pushed.pushed, 2, 'one image + one thumbnail for both photos');
    for (const doc of [first, second]) {
      assert.deepEqual(await bytesOf(hub, doc.storageKey as string), bytes.full);
      assert.deepEqual(await bytesOf(hub, doc.thumbKey as string), bytes.thumb);
    }

    await syncDocs(b, hub, VIEWER);
    const fetched = await syncBlobs(b.blobs, hubBlobs(hub, VIEWER));
    assert.equal(fetched.fetched, 2, 'b fetches each hash once');
    assert.deepEqual(await bytesOf(b, second.storageKey as string), bytes.full);

    // A third photo of the same bytes arrives as a document only: filled from the local copy.
    const third = await addPhoto(a, taskId, bytes, false);
    await syncDocs(a, hub, OWNER);
    await syncDocs(b, hub, VIEWER);
    const copiesBefore = b.blobs.counters.localCopies;
    assert.deepEqual(await b.blobs.missing(), [], 'nothing to fetch');
    assert.equal(b.blobs.counters.localCopies - copiesBefore, 2);
    assert.deepEqual(await bytesOf(b, third.storageKey as string), bytes.full);

    // Offering bytes the hub holds: it asks for none of them.
    const offered = await hubSide.blobNeed({ refs: await a.blobs.held() });
    assert.deepEqual(offered.need, []);
  });

  it('keeps every exchange bounded: per-blob size, refs per request, bytes per answer', async () => {
    const hub = await blobPeer('hub', 'hub', { maxThumbBytes: 300, maxRefsPerRequest: 3, maxBatchBytes: 700 });
    const a = await blobPeer('a');
    const b = await blobPeer('b', 'device', { maxRefsPerRequest: 3, maxBatchBytes: 700 });
    const { taskId } = await seedProject(a);
    const photos: Doc[] = [];
    for (let i = 0; i < 4; i++) photos.push(await addPhoto(a, taskId, photoBytes(30 + 2 * i, 20 + 2 * i)));
    const big = { full: photoBytes(200, 100).full, thumb: stripImageMetadata(pngWithText(400, 300), 'image/png') };
    const bigDoc = await addPhoto(a, taskId, big);
    await syncDocs(a, hub, OWNER);

    // The oversized thumbnail is refused by the hub; everything else arrives in several small batches.
    const pushed = await syncBlobs(a.blobs, hubBlobs(hub, OWNER), { batchBytes: 700 });
    assert.equal(pushed.pushed, 9);
    assert.deepEqual(pushed.rejected.map((r) => r.reason), ['too large']);
    assert.equal(await bytesOf(hub, bigDoc.thumbKey as string), null);

    // A request for more refs than allowed is cut to the limit.
    const refs = (await hub.blobs.held()).slice(0, 6);
    const answer = await hubBlobs(hub, OWNER).blobGet({ refs });
    assert.ok(answer.blobs.length + answer.refused.length <= 3);

    // b fetches everything the hub has, over several budget-limited answers.
    await syncDocs(b, hub, VIEWER);
    const transport = hubBlobs(hub, VIEWER);
    const fetched = await syncBlobs(b.blobs, transport, { push: false });
    assert.equal(fetched.fetched, 9);
    for (const doc of photos) assert.ok(await bytesOf(b, doc.storageKey as string));
    assert.deepEqual(
      (await b.blobs.missing()).map((r) => r.sha256),
      [sha(big.thumb)],
      'only the refused thumbnail is still missing'
    );
  });

  it('caches bytes that overtake their document, within bounds, and stores them when it arrives', async () => {
    const a = await blobPeer('a');
    const b = await blobPeer('b', 'device', { cacheEntries: 2, cacheBytes: 10_000 });
    const { taskId } = await seedProject(a);
    const docs: Doc[] = [];
    const payloads: BlobPayload[] = [];
    for (let i = 0; i < 3; i++) {
      const bytes = photoBytes(30 + i, 20);
      docs.push(await addPhoto(a, taskId, bytes));
      payloads.push({ sha256: sha(bytes.full), variant: 'full', contentType: 'image/jpeg', data: bytes.full.toString('base64') });
    }
    const service = new LoopbackBlobTransport(new BlobService(b.blobs, { kind: 'lan' }), 'lan');
    const put = await service.blobPut({ blobs: payloads });
    assert.equal(put.stored.length, 3, 'accepted into the cache');
    assert.deepEqual(b.blobs.cacheUsage().entries, 2, 'bounded: the oldest was evicted');

    await b.engine.syncWith(link(b, a));
    assert.deepEqual(
      (await b.blobs.missing(['full'])).map((r) => r.sha256),
      [docs[0]!.sha256],
      'cached arrivals were stored once their documents came; the evicted one is still missing'
    );
    assert.deepEqual(b.blobs.cacheUsage(), { entries: 0, bytes: 0 });
    assert.ok(await bytesOf(b, docs[2]!.storageKey as string));

    // A hub (scoped) never caches: bytes for no readable document are refused.
    const hub = await blobPeer('hub', 'hub');
    const refused = await hubBlobs(hub, OWNER).blobPut({ blobs: [payloads[0]!] });
    assert.equal(refused.rejected[0]?.reason, 'no readable photo references it');
    assert.deepEqual(hub.blobs.cacheUsage().entries, 0);
  });
});

describe('photo bytes between paired devices', () => {
  it('Wi-Fi: full images and thumbnails, fetched and pushed by the end that runs the round', async () => {
    const a = await blobPeer('a');
    const b = await blobPeer('b');
    const { taskId } = await seedProject(a);
    const fromA = photoBytes(64, 48);
    const fromB = photoBytes(40, 32);
    const photoA = await addPhoto(a, taskId, fromA);
    await b.engine.syncWith(link(b, a));
    const photoB = await addPhoto(b, taskId, fromB);

    const pair = pairOver('lan', a, b);
    await pair.round();
    pair.stop();
    assert.deepEqual(pair.errors, []);
    assert.deepEqual(await bytesOf(b, photoA.storageKey as string), fromA.full);
    assert.deepEqual(await bytesOf(b, photoA.thumbKey as string), fromA.thumb);
    assert.deepEqual(await bytesOf(a, photoB.storageKey as string), fromB.full);
    assert.deepEqual(await bytesOf(a, photoB.thumbKey as string), fromB.thumb);
    // Only the initiating end exchanges bytes; a follow-up round (after the documents it pushed) moves none.
    assert.ok(pair.results.every((r) => r.at === 'a'));
    assert.equal(pair.results.reduce((n, r) => n + r.fetched + r.pushed, 0), 4);
  });

  it('Bluetooth: thumbnails only, and the serving side refuses full images', async () => {
    const a = await blobPeer('a');
    const b = await blobPeer('b');
    const { taskId } = await seedProject(a);
    const bytes = photoBytes();
    const photo = await addPhoto(a, taskId, bytes);
    await b.engine.syncWith(link(b, a));
    const fromB = photoBytes(40, 32);
    const photoB = await addPhoto(b, taskId, fromB);

    const pair = pairOver('ble', a, b);
    await pair.round();
    pair.stop();
    assert.deepEqual(pair.errors, []);
    assert.deepEqual(await bytesOf(b, photo.thumbKey as string), bytes.thumb, 'thumbnail arrived');
    assert.equal(await bytesOf(b, photo.storageKey as string), null, 'full image did not');
    assert.deepEqual(await bytesOf(a, photoB.thumbKey as string), fromB.thumb);
    assert.equal(await bytesOf(a, photoB.storageKey as string), null);

    // Asked directly over the Bluetooth link, the serving side still refuses a full image.
    const [atB, atA] = linkPair('ble', 'b', 'a');
    new LinkRpc(atA, a.engine.service(), { blobs: new BlobService(a.blobs, { kind: 'ble' }) });
    const rpc = new LinkRpc(atB, b.engine.service(), { blobs: new BlobService(b.blobs, { kind: 'ble' }) });
    const full = { sha256: photo.sha256 as string, variant: 'full' as const };
    const answer = await rpc.blobGet({ refs: [full] });
    assert.deepEqual(answer.refused, [{ ...full, reason: 'thumbnails only over bluetooth' }]);
    const put = await rpc.blobPut({
      blobs: [{ ...{ sha256: photoB.sha256 as string, variant: 'full' }, contentType: 'image/jpeg', data: fromB.full.toString('base64') }],
    });
    assert.equal(put.rejected[0]?.reason, 'thumbnails only over bluetooth');

    // Later, on Wi-Fi, the full images follow.
    const wifi = pairOver('lan', a, b);
    await wifi.round();
    wifi.stop();
    assert.deepEqual(await bytesOf(b, photo.storageKey as string), bytes.full);
    assert.deepEqual(await bytesOf(a, photoB.storageKey as string), fromB.full);
  });

  it('with another person, only photos of shared projects are offered, sent or taken', async () => {
    const a = await blobPeer('a');
    const b = await blobPeer('b');
    const { projectId, taskId } = await seedProject(a);
    const other = await seedProject(a);
    const sharedBytes = photoBytes(64, 48);
    const privateBytes = photoBytes(40, 32);
    const shared = await addPhoto(a, taskId, sharedBytes);
    const priv = await addPhoto(a, other.taskId, privateBytes);
    // Even a device that somehow knows both documents gets the bytes of the shared one only.
    await b.engine.syncWith(link(b, a));
    const scopes = new Set([`p:${projectId}`]);

    const [atB, atA] = linkPair('lan', 'b', 'a');
    new LinkRpc(atA, a.engine.service(), { blobs: new BlobService(a.blobs, { kind: 'lan', scopes: async () => scopes }) });
    const rpc = new LinkRpc(atB, b.engine.service());
    await syncBlobs(b.blobs, rpc);
    assert.deepEqual(await bytesOf(b, shared.storageKey as string), sharedBytes.full);
    assert.equal(await bytesOf(b, priv.storageKey as string), null, 'the serving side refuses the private one');

    // The pushing side keeps it to itself too.
    const c = await blobPeer('c');
    await c.engine.syncWith(link(c, a));
    const [toC, atC] = linkPair('lan', 'a', 'c');
    new LinkRpc(atC, c.engine.service(), { blobs: new BlobService(c.blobs, { kind: 'lan' }) });
    await syncBlobs(a.blobs, new LinkRpc(toC, a.engine.service()), { scopes });
    assert.deepEqual(await bytesOf(c, shared.storageKey as string), sharedBytes.full);
    assert.equal(await bytesOf(c, priv.storageKey as string), null);
  });

  it('a peer from before blobs answers unknown op: the round still succeeds', async () => {
    const a = await blobPeer('a');
    const b = await blobPeer('b');
    const { taskId } = await seedProject(a);
    await addPhoto(b, taskId);
    const [atA, atB] = linkPair('lan', 'a', 'b');
    new LinkRpc(atB, b.engine.service()); // no blob service: an older peer
    const rpc = new LinkRpc(atA, a.engine.service());
    await a.engine.syncWith(rpc);
    const result = await syncBlobs(a.blobs, rpc);
    assert.equal(result.unsupported, true);
  });
});
