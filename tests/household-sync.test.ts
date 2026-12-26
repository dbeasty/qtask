/**
 * Household sharing across the sync routes: a project made on a device that was offline,
 * and one exchanged directly between two people's phones (Bluetooth uses the same
 * HubAuthorizer). A device knows only the intent (`shareMode`); the server supplies the
 * people, from the household as it is when the project arrives.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request, { serve } from './helpers/http.js';
import type { Express } from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { makePeer, type Peer } from './helpers/syncHarness.ts';
import { HubAuthorizer } from '../src/sync/authorizer.ts';
import { HttpSyncTransport, LoopbackTransport } from '../src/sync/transport.ts';

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-household-sync-jwt-secret';
process.env.SERVE_CLIENT = 'false';
process.env.QTASK_SYNC_HUB = 'true';

let mongo: MongoMemoryServer;
let app: Express;
let server: Server;
let baseUrl: string;
let counter = 0;

before(async () => {
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  const { createApp } = await import('../src/app.ts');
  const express = await createApp({ connect: true, startWorker: false });
  app = await serve(express);
  server = await new Promise<Server>((resolve) => {
    const s = express.listen(0, '127.0.0.1', () => resolve(s));
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const { stopEmbeddingWorker } = await import('../src/services/embeddingQueue.ts');
  stopEmbeddingWorker();
  const { disconnectData } = await import('../src/data/index.ts');
  await disconnectData();
  await mongoose.disconnect();
  await mongo.stop();
});

type TestUser = { userId: string; token: string };
type Members = Array<{ userId: string; role: string }>;

async function newUser(label: string): Promise<TestUser> {
  const { collection } = await import('../src/data/index.ts');
  const { signToken } = await import('../src/auth/jwt.ts');
  const email = `hsync-${label}-${++counter}@example.com`;
  const user = await collection('users').create({ email, passwordHash: 'unused', emailVerified: true });
  const userId = String(user._id);
  return { userId, token: signToken({ sub: userId, email }) };
}

/** Sets the household directly; how people get into it is household-sharing.test.ts's subject. */
async function setHousehold(owner: TestUser, members: Members) {
  const { collection } = await import('../src/data/index.ts');
  await collection('users').updateOne({ _id: owner.userId }, { $set: { household: members } });
}

const editor = (user: TestUser) => ({ userId: user.userId, role: 'editor' });

function sync(device: Peer, user: TestUser) {
  return device.engine.syncWith(new HttpSyncTransport({ baseUrl, getToken: () => user.token }));
}

async function makeOnDevice(device: Peer, user: TestUser, extra: Record<string, unknown>): Promise<string> {
  const doc = await device.store.collection('projects').create({
    userId: user.userId, name: 'Made on a phone', collaborators: [], status: 'todo', percentComplete: 0, sortOrder: 0, parentId: null, ...extra,
  });
  return String(doc._id);
}

async function onServer(id: string) {
  const { collection } = await import('../src/data/index.ts');
  return collection('projects').findById(id);
}

const people = (doc: unknown) =>
  (((doc as { collaborators?: Members } | null)?.collaborators ?? []) as Members).map((c) => c.userId).sort();

const removeFromHousehold = (owner: TestUser, member: TestUser) =>
  request(app).delete(`/api/household/${member.userId}`).set('Authorization', `Bearer ${owner.token}`).expect(200);

describe('a project made offline reaches the server', () => {
  it('uses the household at the moment it syncs, not when it was created, and the device learns it at once', async () => {
    const [alice, bob, carol, dave] = [await newUser('a'), await newUser('b'), await newUser('c'), await newUser('d')];
    await setHousehold(alice, [editor(bob), editor(carol)]);
    const phone = await makePeer(`phone-${++counter}`);
    const id = await makeOnDevice(phone, alice, { shareMode: 'household' });
    // Carol leaves while the phone is offline: the project must not reach them.
    await removeFromHousehold(alice, carol);
    // Dave joins meanwhile: they get it, as they get every household project made before they joined.
    await setHousehold(alice, [editor(bob), editor(dave)]);

    const result = await sync(phone, alice);
    assert.equal(result.rejected.length, 0);
    const expected = [bob.userId, dave.userId].sort();
    assert.deepEqual(people(await onServer(id)), expected);
    assert.deepEqual(people(await phone.inner.collection('projects').findById(id)), expected);

    const bobs = await makePeer(`phone-${++counter}`);
    await sync(bobs, bob);
    assert.equal((await bobs.inner.collection('projects').findById(id))?.name, 'Made on a phone');
  });

  it('shares nothing for private, custom or unrecorded intent', async () => {
    const [alice, bob] = [await newUser('a'), await newUser('b')];
    await setHousehold(alice, [editor(bob)]);
    const phone = await makePeer(`phone-${++counter}`);
    const ids = [];
    for (const extra of [{ shareMode: 'private' }, { shareMode: 'custom' }, {}]) ids.push(await makeOnDevice(phone, alice, extra));
    await sync(phone, alice);
    for (const id of ids) assert.deepEqual(people(await onServer(id)), []);
    assert.equal((await onServer(ids[2]!))?.shareMode, undefined, 'no intent is invented on arrival');
  });

  it('gives a sub-project its top project\'s people, in either order of arrival', async () => {
    const [alice, bob] = [await newUser('a'), await newUser('b')];
    await setHousehold(alice, [editor(bob)]);
    const phone = await makePeer(`phone-${++counter}`);
    const top = await makeOnDevice(phone, alice, { shareMode: 'household' });
    const early = await makeOnDevice(phone, alice, { shareMode: 'custom', parentId: top });
    await sync(phone, alice);
    const late = await makeOnDevice(phone, alice, { shareMode: 'custom', parentId: early });
    await sync(phone, alice);
    for (const id of [top, early, late]) assert.deepEqual(people(await onServer(id)), [bob.userId]);

    const orphanTop = 'f'.repeat(24);
    const orphan = await makeOnDevice(phone, alice, { shareMode: 'custom', parentId: orphanTop });
    await sync(phone, alice);
    assert.deepEqual(people(await onServer(orphan)), []);
    await makeOnDevice(phone, alice, { _id: orphanTop, shareMode: 'household' });
    await sync(phone, alice);
    assert.deepEqual(people(await onServer(orphan)), [bob.userId]);
  });

  it('does not bring back someone taken off one project when the device edits it', async () => {
    const [alice, bob] = [await newUser('a'), await newUser('b')];
    await setHousehold(alice, [editor(bob)]);
    const phone = await makePeer(`phone-${++counter}`);
    const id = await makeOnDevice(phone, alice, { shareMode: 'household' });
    await sync(phone, alice);
    await request(app).delete(`/api/projects/${id}/collaborators/${bob.userId}`).set('Authorization', `Bearer ${alice.token}`);
    assert.deepEqual(people(await onServer(id)), []);

    await phone.store.collection('projects').updateOne({ _id: id }, { $set: { name: 'Renamed offline' } });
    const child = await makeOnDevice(phone, alice, { shareMode: 'custom', parentId: id });
    await sync(phone, alice);
    assert.equal((await onServer(id))?.name, 'Renamed offline');
    assert.deepEqual(people(await onServer(id)), []);
    assert.deepEqual(people(await onServer(child)), []);
  });
});

describe('a project made in the Mac app', () => {
  it('is private: its form offers no sharing choice, so none is recorded', async () => {
    const { projectService } = await import('../src/services/projectService.ts');
    const alice = await newUser('a');
    process.env.QTASK_LOCAL = '1';
    try {
      assert.equal((await projectService.createProject(alice.userId, 'On the Mac')).shareMode, 'private');
    } finally {
      delete process.env.QTASK_LOCAL;
    }
    assert.equal((await projectService.createProject(alice.userId, 'On the web')).shareMode, 'household');
  });
});

describe('household changes and devices', () => {
  it('a removal reaches the owner\'s device even over an unsynced edit, and stops the member', async () => {
    const [alice, bob] = [await newUser('a'), await newUser('b')];
    await setHousehold(alice, [editor(bob)]);
    const [phone, bobs] = [await makePeer(`phone-${++counter}`), await makePeer(`phone-${++counter}`)];
    const id = await makeOnDevice(phone, alice, { shareMode: 'household' });
    await sync(phone, alice);
    await sync(bobs, bob);

    await phone.store.collection('projects').updateOne({ _id: id }, { $set: { name: 'Edited offline' } });
    await removeFromHousehold(alice, bob);
    await sync(phone, alice);
    assert.deepEqual(people(await onServer(id)), []);
    assert.deepEqual(people(await phone.inner.collection('projects').findById(id)), []);

    await bobs.store.collection('projects').updateOne({ _id: id }, { $set: { name: 'Still mine?' } });
    const result = await sync(bobs, bob);
    assert.equal(result.rejected.length, 1);
    assert.equal((await onServer(id))?.name, 'Edited offline');
  });

  it('lets only the owner change shareMode by sync', async () => {
    const [alice, bob] = [await newUser('a'), await newUser('b')];
    await setHousehold(alice, [{ userId: bob.userId, role: 'manager' }]);
    const [phone, bobs] = [await makePeer(`phone-${++counter}`), await makePeer(`phone-${++counter}`)];
    const id = await makeOnDevice(phone, alice, { shareMode: 'household' });
    await sync(phone, alice);
    await sync(bobs, bob);
    await bobs.store.collection('projects').updateOne({ _id: id }, { $set: { shareMode: 'custom' } });
    assert.equal((await sync(bobs, bob)).rejected.length, 1);
    assert.equal((await onServer(id))?.shareMode, 'household');
  });
});

describe('two people\'s phones, no server', () => {
  // What Bluetooth does between accounts: the holder's own copy decides what the other may read.
  const nearby = (from: Peer, to: Peer, as: TestUser) =>
    to.engine.syncWith(new LoopbackTransport(from.engine.service(new HubAuthorizer(from.store, as.userId))));

  it('shows a household project only once the server has named its people', async () => {
    const [alice, bob, stranger] = [await newUser('a'), await newUser('b'), await newUser('s')];
    await setHousehold(alice, [editor(bob)]);
    const [phone, bobs, other] = [await makePeer(`phone-${++counter}`), await makePeer(`phone-${++counter}`), await makePeer(`phone-${++counter}`)];
    const id = await makeOnDevice(phone, alice, { shareMode: 'household' });
    await nearby(phone, bobs, bob);
    assert.equal(await bobs.inner.collection('projects').findById(id), null);

    await sync(phone, alice);
    await nearby(phone, bobs, bob);
    await nearby(phone, other, stranger);
    assert.equal((await bobs.inner.collection('projects').findById(id))?.shareMode, 'household');
    assert.equal(await other.inner.collection('projects').findById(id), null);
  });
});
