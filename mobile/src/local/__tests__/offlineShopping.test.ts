/**
 * Shopping and photos in offline mode, on the real runtime (store, sync engine, records) with
 * only the native parts faked, and a real sync hub (engine, HubAuthorizer, blobs) behind `fetch`.
 */
import '../../shims/install';
jest.mock('../../../modules/qtask-native', () => require('../testing/fakeDevice').fakeNative());
jest.mock('expo-secure-store', () => require('../testing/fakeDevice').fakeSecureStore());
jest.mock('expo-file-system', () => require('../testing/fakeDevice').fakeFileSystem());

import { HubAuthorizer } from '@qtask/server/sync/authorizer';
import { BlobService, BlobStore } from '@qtask/server/sync/blobs';
import { SyncEngine } from '@qtask/server/sync/engine';
import { MemoryMetaStore } from '@qtask/server/sync/meta';
import { SyncDataStore } from '@qtask/server/sync/tracker';
import { MemoryDataStore } from '@qtask/server/data/memory/store';
import type { ObjectStorage } from '@qtask/server/services/storage/types';
import type { LanSyncOptions } from '@qtask/server/sync/lan/rpc';
import { jpegWithExif, SECRET } from '../../../../tests/helpers/testImages';
import * as client from '../../api/client';
import { setStoredToken } from '../../config/storage';
import * as photos from '../../photos/photoApi';
import * as localApi from '../localApi';
import { setMode } from '../mode';
import { PersistentStore } from '../persistentStore';
import { photoStorage } from '../photoStorage';
import { offline } from '../runtime';

// Hermes has no Symbol.species for typed arrays: a Buffer's native subarray() is a plain
// Uint8Array there. Make V8 do the same, or code that only fails on a phone passes here.
Object.defineProperty(Buffer, Symbol.species, { value: Uint8Array });

const fs = jest.requireMock('expo-file-system') as { File: any; files: Map<string, Uint8Array> };
const ALICE = 'a'.repeat(24);
const BOB = 'b'.repeat(24);
const HUB = 'https://hub.test';

const hubFiles = new Map<string, { body: Buffer; contentType: string }>();
const hubStorage: ObjectStorage = {
  put: async (k, body, contentType) => void hubFiles.set(k, { body, contentType }),
  get: async (k) => hubFiles.get(k) ?? null,
  has: async (k) => hubFiles.has(k),
  delete: async (k) => void hubFiles.delete(k),
} as ObjectStorage;
let hubStore: SyncDataStore;
let hubUser = ALICE;
let online = true;

function photoFile(name: string, width = 64, height = 48): string {
  const uri = `file:///tmp/${name}.jpg`;
  fs.files.set(uri, new Uint8Array(jpegWithExif(width, height)));
  return uri;
}
const upload = (taskId: string, extra: Partial<photos.UploadFiles> = {}) =>
  photos.uploadAttachmentFiles(taskId, {
    role: 'reference',
    photoUri: photoFile('full'),
    thumbUri: photoFile('thumb', 32, 24),
    ...extra,
  });

async function newList(title = 'Groceries') {
  return client.createTask({ title, kind: 'shopping' } as never);
}

beforeAll(async () => {
  const meta = new MemoryMetaStore({ nodeId: 'hub' });
  hubStore = new SyncDataStore(new MemoryDataStore(), meta);
  const engine = new SyncEngine({ store: hubStore, meta, role: 'hub' });
  await engine.init();
  const blobs = new BlobStore({ engine, storage: hubStorage });
  global.fetch = (async (url: string, init: RequestInit) => {
    if (!online) throw new Error('offline');
    const op = new URL(url).pathname.replace('/api/sync/', '');
    const auth = new HubAuthorizer(hubStore, hubUser);
    const docs = engine.service(auth);
    const bytes = new BlobService(blobs, { authorizer: auth, kind: 'http' });
    const body = JSON.parse(String(init.body));
    const answer =
      op === 'hello' ? await docs.hello(body)
      : op === 'pull' ? await docs.pull(body)
      : op === 'push' ? await docs.push(body)
      : op === 'blobs/need' ? await bytes.blobNeed(body)
      : op === 'blobs/get' ? await bytes.blobGet(body)
      : await bytes.blobPut(body);
    return { ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(answer)) } as Response;
  }) as never;
  await setStoredToken('token');
  await setMode({ mode: 'local', accountless: true });
  await offline.start();
});

afterAll(() => offline.disconnectCloud());

describe('shopping on the phone, with no account and no network', () => {
  beforeAll(() => {
    online = false;
  });

  it('adds, checks off, prices and removes items, and remembers them', async () => {
    const list = await newList();
    expect(list.kind).toBe('shopping');
    const milk = await client.addMaterial(list._id, { description: 'Milk', quantity: 2 });
    expect(typeof milk.lineId).toBe('string');
    const added = milk.task.materials!.find((l) => l._id === milk.lineId)!;
    expect(added).toMatchObject({ description: 'Milk', quantity: 2, addedBy: offline.ownerId });
    expect(added.category).toBeTruthy();

    const bought = await client.patchMaterial(list._id, milk.lineId, { status: 'purchased', actualUnitPrice: 1.5, store: 'Lidl' });
    expect(bought.task.materials![0]).toMatchObject({ status: 'purchased', actualUnitPrice: 1.5, purchasedBy: offline.ownerId });
    expect(typeof bought.task.materials![0]!.purchasedAt).toBe('string');

    // The next list knows the price and the store.
    const again = await client.addMaterial((await newList('Next week'))._id, { description: 'milk' });
    expect(again.task.materials![0]).toMatchObject({ unitPrice: 1.5, store: 'Lidl' });

    const gone = await client.deleteMaterial(list._id, milk.lineId);
    expect(gone.task.materials).toEqual([]);
    await expect(client.patchMaterial(list._id, milk.lineId, { status: 'purchased' })).rejects.toMatchObject({ status: 404 });
  });

  it('keeps both of two changes made at the same moment', async () => {
    const list = await newList();
    await Promise.all(['Eggs', 'Bread', 'Rice'].map((description) => client.addMaterial(list._id, { description })));
    const task = await client.getTask(list._id);
    expect(task.materials!.map((l) => l.description)).toEqual(['Eggs', 'Bread', 'Rice']);
  });

  it('works on the items of a subtask', async () => {
    const task = await client.createTask({ title: 'Fix roof' } as never);
    const sub = { _id: 'c'.repeat(24), title: 'Buy', materials: [], steps: [], laborLines: [], subtasks: [] };
    await offline.tracked.collection('tasks').updateOne({ _id: task._id }, { $set: { subtasks: [sub] } });
    const { task: after, lineId } = await client.addMaterial(task._id, { description: 'Nails' }, [sub._id]);
    expect((after.subtasks![0] as any).materials[0]).toMatchObject({ _id: lineId, description: 'Nails' });
    expect(after.materials ?? []).toEqual([]);
    await expect(client.addMaterial(task._id, { description: 'x' }, ['d'.repeat(24)])).rejects.toMatchObject({ status: 404 });
  });

  it('answers who is getting it the way the server does', async () => {
    const CAROL = 'e'.repeat(24);
    const DAN = 'f'.repeat(24);
    const project = await localApi.createProject({ name: 'House' } as never);
    const projects = offline.tracked.collection('projects');
    await projects.updateOne({ _id: project._id }, { $set: { collaborators: [{ userId: DAN, role: 'viewer' }] } });
    const list = await client.createTask({ title: 'Weekly', kind: 'shopping', projectId: project._id } as never);
    const milk = (await client.addMaterial(list._id, { description: 'Milk' })).lineId;
    const eggs = (await client.addMaterial(list._id, { description: 'Eggs' })).lineId;

    // As an editor: anyone who can see the list, nobody else.
    await client.patchMaterial(list._id, eggs, { assigneeId: DAN });
    await expect(client.patchMaterial(list._id, milk, { assigneeId: CAROL })).rejects.toMatchObject({ status: 400 });

    // As an executor: claim for yourself and let go of your own claim, nothing else.
    await projects.updateOne(
      { _id: project._id },
      { $set: { userId: CAROL, collaborators: [{ userId: offline.ownerId, role: 'executor' }, { userId: DAN, role: 'viewer' }] } },
    );
    await expect(client.patchMaterial(list._id, milk, { assigneeId: DAN })).rejects.toMatchObject({ status: 403 });
    await expect(client.patchMaterial(list._id, eggs, { assigneeId: null })).rejects.toMatchObject({ status: 403 });
    await expect(client.patchMaterial(list._id, eggs, { assigneeId: offline.ownerId })).rejects.toMatchObject({ status: 403 });
    const mine = await client.patchMaterial(list._id, milk, { assigneeId: offline.ownerId });
    expect(mine.task.materials!.find((l) => l._id === milk)!.assigneeId).toBe(offline.ownerId);
    const released = await client.patchMaterial(list._id, milk, { assigneeId: null });
    expect(released.task.materials!.find((l) => l._id === milk)!.assigneeId).toBeUndefined();
  });

  it('keeps stores, spots and usual items, and learns from a finished trip', async () => {
    const list = await newList();
    const { store, created } = await client.resolveShoppingStore(list._id, '  Home   Depot ');
    expect(created).toBe(true);
    expect((await client.resolveShoppingStore(list._id, 'home depot')).store._id).toBe(store._id);
    await client.setStoreHere(store._id, { lat: 1, lng: 2 });
    await client.saveStoreLocation(store._id, { item: 'Nails', aisle: '24' });
    await client.saveStoreLocation(store._id, { item: 'nails', bay: '3' });
    const { locations } = await client.getStoreLocations(store._id);
    expect(locations).toHaveLength(1);
    expect(locations[0]).toMatchObject({ aisle: '24', bay: '3' });

    await client.setShoppingStaples(list._id, [{ description: 'Nails' }, { description: 'Tape' }]);
    const first = await client.addShoppingStaples(list._id);
    expect(first.added).toHaveLength(2);
    expect((await client.addShoppingStaples(list._id)).skipped).toHaveLength(2);
    expect(first.task).not.toHaveProperty('staples');

    await expect(client.finishShoppingTrip(list._id)).rejects.toMatchObject({ status: 400 });
    const nails = first.task.materials!.find((l) => l.description === 'Nails')!;
    const photo = await upload(list._id, { role: 'purchased', materialLineId: nails._id });
    await client.patchMaterial(list._id, nails._id!, { status: 'purchased', category: 'Hardware' });
    const { task, store: learned } = await client.finishShoppingTrip(list._id, { store: 'Home Depot' });
    expect(task.materials!.map((l) => l.description)).toEqual(['Tape']);
    expect(learned).toMatchObject({ _id: store._id, tripCount: 1 });

    const [kept] = await photos.listAttachments(list._id);
    expect(kept).toMatchObject({ _id: photo._id, caption: 'Nails' });
    expect(kept!.materialLineId).toBeUndefined();

    const context = await client.getShoppingContext(list._id);
    expect(context).toMatchObject({ canUseStores: true, canEditStaples: true });
    expect(context.staples).toHaveLength(2);
    expect(context.stores.map((s) => s.name)).toContain('Home Depot');
  });

  it('keeps a photo as files without its metadata, and frees them with it', async () => {
    const list = await newList();
    const { lineId } = await client.addMaterial(list._id, { description: 'Paint' });
    const photo = await upload(list._id, { materialLineId: lineId });
    expect(photo).toMatchObject({ width: 64, height: 48, createdBy: offline.ownerId });
    const source = await photos.authedImageSource(photo.url);
    expect(source).toMatchObject({ onDevice: true });
    expect(Buffer.from(fs.files.get(source!.uri)!).includes(SECRET.slice(0, 10))).toBe(false);

    await client.deleteMaterial(list._id, lineId);
    expect(await photos.listAttachments(list._id)).toEqual([]);
    expect(fs.files.has(source!.uri)).toBe(false);

    const other = await upload(list._id);
    const uri = (await photos.authedImageSource(other.url))!.uri;
    await client.deleteTask(list._id);
    expect(fs.files.has(uri)).toBe(false);
    fs.files.set('file:///tmp/bad.jpg', new Uint8Array([1, 2, 3]));
    await expect(upload((await newList())._id, { photoUri: 'file:///tmp/bad.jpg' })).rejects.toMatchObject({ status: 415 });
  });

  it('is all still there after the app restarts', async () => {
    const list = await newList('Restart');
    await upload(list._id);
    await offline.flushWrites();
    const reloaded = await new PersistentStore().load();
    for (const coll of ['tasks', 'attachments', 'stores', 'storeLocations', 'itemMemories'] as const) {
      const before = await offline.tracked.collection(coll).countDocuments({});
      expect(before).toBeGreaterThan(0);
      expect(await reloaded.collection(coll).countDocuments({})).toBe(before);
    }
  });

  it('refuses storage keys that reach outside the photo folder', async () => {
    for (const key of ['attachments/../../x.jpg', '../x.jpg', '/etc/passwd', 'other/x.jpg']) {
      await expect(photoStorage.put(key, Buffer.from('x'), 'image/jpeg')).rejects.toThrow();
    }
  });
});

describe('who a project is for', () => {
  it('stays private without an account, whatever was asked', async () => {
    expect((await client.createProject({ name: 'Mine', shareMode: 'household' })).shareMode).toBe('private');
    expect((await client.createProject({ name: 'Mine too' })).shareMode).toBe('private');
  });
});

describe('with the server', () => {
  it('records the choice for the server to act on, and nobody until then', async () => {
    online = true;
    await setMode({ mode: 'local', accountless: false });
    await offline.connectCloud(HUB, () => 'token');
    await offline.syncNow();
    const made = await client.createProject({ name: 'Ours', shareMode: 'household' });
    expect(made).toMatchObject({ shareMode: 'household', collaborators: [] });
    expect((await client.createProject({ name: 'Just me', shareMode: 'private' })).shareMode).toBe('private');
    await offline.syncNow();
    expect(await hubStore.collection('projects').findById(made._id)).toMatchObject({ userId: ALICE, shareMode: 'household' });
    const before = await hubStore.collection('projects').find({ name: 'Mine' });
    expect(before.map((p) => p.shareMode)).toEqual(['private']);
  });

  it('sends what was made offline, photos included, once the phone signs in', async () => {
    const list = await newList('Offline list');
    await client.addMaterial(list._id, { description: 'Butter' });
    const photo = await upload(list._id);
    online = true;
    await setMode({ mode: 'local', accountless: false });
    await offline.connectCloud(HUB, () => 'token');
    await offline.syncNow();

    const there = await hubStore.collection('tasks').findById(list._id);
    expect(there).toMatchObject({ userId: ALICE, title: 'Offline list' });
    const doc = await hubStore.collection('attachments').findById(photo._id);
    expect(doc!.createdBy).toBe(ALICE);
    expect(hubFiles.has(String(doc!.storageKey))).toBe(true);
    expect(hubFiles.has(String(doc!.thumbKey))).toBe(true);
    // Remembered prices came along to the account.
    const next = await client.addMaterial(list._id, { description: 'Milk' });
    expect(next.task.materials!.at(-1)).toMatchObject({ unitPrice: 1.5 });
  });

  it('stores a photo taken elsewhere, shows it offline, and frees it when it is deleted there', async () => {
    const list = await newList('Shared list');
    const mine = await upload(list._id);
    await offline.syncNow();
    const original = await hubStore.collection('attachments').findById(mine._id);
    const id = 'e'.repeat(24);
    const body = Buffer.from(hubFiles.get(String(original!.thumbKey))!.body);
    const { createHash } = require('node:crypto') as typeof import('node:crypto');
    const sha = createHash('sha256').update(body).digest('hex');
    const key = 'attachments/0e0e0e0e-1111-4222-8333-444444444444.jpg';
    hubFiles.set(key, { body, contentType: 'image/jpeg' });
    const { _id: _o, createdAt: _c, updatedAt: _u, ...rest } = original!;
    await hubStore.collection('attachments').create({ ...rest, _id: id, storageKey: key, thumbKey: key, sha256: sha, thumbSha256: sha });
    const revision = offline.revision;
    await offline.syncNow();
    expect(offline.revision).toBeGreaterThan(revision);
    online = false;
    const source = await photos.authedImageSource(`/api/attachments/${id}/file`);
    expect(source).toMatchObject({ onDevice: true });
    expect(Buffer.from(fs.files.get(source!.uri)!).equals(body)).toBe(true);

    online = true;
    await hubStore.collection('attachments').deleteOne({ _id: id });
    await offline.syncNow();
    const keep = new Set<string>();
    for (const d of await offline.tracked.collection('attachments').find({})) keep.add(String(d.storageKey)).add(String(d.thumbKey));
    await photoStorage.sweep(keep);
    expect(fs.files.has(source!.uri)).toBe(false);
    expect((await photos.authedImageSource(mine.url))!.onDevice).toBe(true);
  });
});

describe('another person’s phone over Bluetooth', () => {
  it('sees photos of shared projects only, and cannot pass for one of my own devices', async () => {
    const shared = await localApi.createProject({ name: 'Cabin' } as never);
    await offline.tracked.collection('projects').updateOne({ _id: shared._id }, { $set: { collaborators: [{ userId: BOB, role: 'viewer' }] } });
    const rt = offline as unknown as {
      peerOwners: Record<string, string>;
      photoScopes(peer: string): Promise<Set<string> | null>;
      service: LanSyncOptions['service'] & ((link: { peerId: string }) => any);
    };
    rt.peerOwners['bob-phone'] = BOB;
    rt.peerOwners['my-mac'] = ALICE;
    expect(await rt.photoScopes('bob-phone')).toEqual(new Set([`p:${shared._id}`]));
    expect(await rt.photoScopes('my-mac')).toBeNull();
    expect(await rt.photoScopes('stranger')).toEqual(new Set());

    const pull = { collections: ['tasks'], cursor: {}, limit: 100 };
    const asBob = rt.service({ peerId: 'bob-phone' });
    await expect(asBob.pull({ ...pull, from: 'my-mac' })).rejects.toThrow('different device');
    await expect(asBob.push({ from: 'my-mac', docs: [] })).rejects.toThrow('different device');
    await expect(asBob.hello({ protocol: 1, nodeId: 'my-mac', epoch: 'x', owner: ALICE })).rejects.toThrow('different device');
    await expect(rt.service({ peerId: 'stranger' }).pull({ ...pull, from: 'stranger' })).rejects.toThrow('whose it is');
  });
});
