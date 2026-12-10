/**
 * Photo bytes through the real hub (shopping plan Phase 8b): a device that reconnects pulls the
 * bytes it lacks from `/api/sync/blobs/*` and pushes photos it took offline, over real HTTP,
 * against the app's own data backend and object storage.
 *
 * Runs on any data backend (QTASK_TEST_BACKEND=kdb) and storage backend (STORAGE_BACKEND=kdb).
 */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from './helpers/http.js';
import type { Express } from 'express';
import { waitForNewestToken } from './helpers/testEmail.ts';
import { jpegWithExif, SECRET } from './helpers/testImages.ts';
import { makePeer, type Peer } from './helpers/syncHarness.ts';
import { HttpSyncTransport } from '../src/sync/transport.ts';
import { DeviceSyncClient } from '../src/sync/client.ts';
import { BlobStore, syncBlobs } from '../src/sync/blobs.ts';
import { LocalObjectStorage } from '../src/services/storage/local.ts';
import { stripImageMetadata } from '../src/utils/images.ts';

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-jwt-secret-for-ci-only';
process.env.SERVE_CLIENT = 'false';
process.env.QTASK_SYNC_HUB = 'true';

let mongo: MongoMemoryServer;
let app: Express;
let server: Server;
let baseUrl: string;
let storageRoot: string;
let testStorage: import('./helpers/testObjectStorage.ts').TestObjectStorage;
let hubStorage: import('../src/services/storage/types.js').ObjectStorage;
const roots: string[] = [];

before(async () => {
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  storageRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'qtask-blob-hub-'));
  const { createTestObjectStorage } = await import('./helpers/testObjectStorage.ts');
  const { setObjectStorageForTests } = await import('../src/services/storage/index.js');
  testStorage = await createTestObjectStorage(storageRoot, Number(process.env.KDB_TEST_PORT_STORAGE_BLOBS ?? 7925));
  hubStorage = testStorage.storage;
  setObjectStorageForTests(hubStorage);
  const { createApp } = await import('../src/app.ts');
  app = await createApp({ connect: true, startWorker: false });
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const { stopEmbeddingWorker } = await import('../src/services/embeddingQueue.ts');
  stopEmbeddingWorker();
  const { setObjectStorageForTests } = await import('../src/services/storage/index.js');
  setObjectStorageForTests(null);
  await testStorage.stop();
  const { disconnectData } = await import('../src/data/index.ts');
  await disconnectData();
  await mongoose.disconnect();
  await mongo.stop();
  await Promise.all([storageRoot, ...roots].map((r) => fs.rm(r, { recursive: true, force: true })));
});

async function registerAndVerify(email: string, password = 'password1234') {
  const { testEmailOutbox } = await import('../src/services/emailService.ts');
  const previous = testEmailOutbox.verification.length;
  await request(server).post('/api/auth/register').send({ email, password, acceptLegal: true }).expect(201);
  const token = await waitForNewestToken(() => testEmailOutbox.verification, previous);
  await request(server).post('/api/auth/verify-email').send({ token }).expect(200);
  const login = await request(server).post('/api/auth/login').send({ email, password }).expect(200);
  const me = await request(server).get('/api/auth/me').set('Authorization', `Bearer ${login.body.token}`).expect(200);
  return { token: login.body.token as string, userId: me.body.user.id as string, email };
}

type User = Awaited<ReturnType<typeof registerAndVerify>>;
const auth = (user: User) => ({ Authorization: `Bearer ${user.token}` });
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

function binary(res: import('superagent').Response, callback: (err: Error | null, body: Buffer) => void) {
  const chunks: Buffer[] = [];
  res.on('data', (chunk: Buffer) => chunks.push(chunk));
  res.on('end', () => callback(null, Buffer.concat(chunks)));
}

interface Device extends Peer {
  storage: LocalObjectStorage;
  blobs: BlobStore;
  client: DeviceSyncClient;
  transport: HttpSyncTransport;
}

async function device(name: string, user: User): Promise<Device> {
  const peer = await makePeer(name);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), `qtask-blob-dev-${name}-`));
  roots.push(root);
  const storage = new LocalObjectStorage(root);
  const blobs = new BlobStore({ engine: peer.engine, storage });
  const transport = new HttpSyncTransport({ baseUrl, getToken: () => user.token });
  const client = new DeviceSyncClient({ engine: peer.engine, transport, getToken: () => user.token, blobs });
  return { ...peer, storage, blobs, client, transport };
}

async function invite(owner: User, invitee: User, projectId: string, role: 'editor' | 'executor' | 'viewer') {
  const res = await request(server).post(`/api/projects/${projectId}/collaborators`).set(auth(owner)).send({ email: invitee.email, role }).expect(201);
  await request(server).post(`/api/invites/${res.body.invite._id}/accept`).set(auth(invitee)).expect(200);
}

describe('photo bytes through the hub', () => {
  let owner: User;
  let viewer: User;
  let stranger: User;
  let projectId: string;
  let taskId: string;
  let uploaded: { _id: string; sha256: string };

  before(async () => {
    owner = await registerAndVerify('blob-owner@example.com');
    viewer = await registerAndVerify('blob-viewer@example.com');
    stranger = await registerAndVerify('blob-stranger@example.com');
    projectId = (await request(server).post('/api/projects').set(auth(owner)).send({ name: 'Kitchen' }).expect(201)).body.project._id;
    await invite(owner, viewer, projectId, 'viewer');
    taskId = (await request(server).post('/api/tasks').set(auth(owner)).send({ title: 'Tiles', projectId }).expect(201)).body.task._id;
    // A photo uploaded on the web: stripped server-side, stored in the hub's object storage.
    const res = await request(server)
      .post(`/api/tasks/${taskId}/attachments`)
      .set(auth(owner))
      .field('role', 'reference')
      .attach('photo', jpegWithExif(), { filename: 'p.jpg', contentType: 'image/jpeg' })
      .attach('thumb', jpegWithExif(32, 24), { filename: 't.jpg', contentType: 'image/jpeg' })
      .expect(201);
    uploaded = res.body.attachment;
  });

  it('a reconnecting device pulls the bytes it lacks, verified against sha256', async () => {
    const phone = await device('viewer-phone', viewer);
    const result = await phone.client.syncNow();
    assert.ok(result && result.pulled > 0);
    const doc = await phone.inner.collection('attachments').findById(uploaded._id);
    assert.ok(doc, 'the photo document arrived');
    assert.equal(typeof doc.thumbSha256, 'string', 'new photos carry their thumbnail hash');

    const status = await phone.client.status();
    assert.equal(status.lastBlobError, undefined);
    assert.deepEqual(status.lastBlobs, { fetched: 2, pushed: 0, refused: 0, rejected: 0 });
    const full = (await phone.storage.get(doc.storageKey as string))!.body;
    const thumb = (await phone.storage.get(doc.thumbKey as string))!.body;
    assert.equal(sha(full), uploaded.sha256);
    assert.equal(sha(thumb), doc.thumbSha256);
    assert.ok(!full.includes(Buffer.from(SECRET)) && !thumb.includes(Buffer.from(SECRET)), 'stripped bytes only');

    await phone.client.syncNow();
    assert.deepEqual((await phone.client.status()).lastBlobs, { fetched: 0, pushed: 0, refused: 0, rejected: 0 }, 'nothing twice');
  });

  it('a device pushes a photo it took offline; the hub stores it once and serves it', async () => {
    const mac = await device('owner-mac', owner);
    await mac.client.syncNow();

    // Offline: the device's upload path stored stripped bytes and created the document.
    const id = randomUUID();
    const body = stripImageMetadata(jpegWithExif(80, 60), 'image/jpeg');
    const storageKey = `attachments/${id}.jpg`;
    await mac.storage.put(storageKey, body, 'image/jpeg');
    const offline = await mac.store.collection('attachments').create({
      taskId,
      subtaskPath: [],
      role: 'progress',
      storageKey,
      thumbKey: storageKey,
      contentType: 'image/jpeg',
      width: 80,
      height: 60,
      bytes: body.length,
      sha256: sha(body),
      thumbSha256: sha(body),
      createdBy: owner.userId,
    });

    const result = await mac.client.syncNow();
    assert.deepEqual(result?.rejected, []);
    assert.equal((await mac.client.status()).lastBlobs?.pushed, 1, 'image and thumbnail are one blob here');
    const served = await request(server)
      .get(`/api/attachments/${offline._id}/file`)
      .set(auth(owner))
      .buffer(true)
      .parse(binary)
      .expect(200);
    assert.deepEqual(served.body, body);

    // Dedupe: the next round offers it again and the hub needs nothing.
    await mac.client.syncNow();
    assert.equal((await mac.client.status()).lastBlobs?.pushed, 0);
    const need = await mac.transport.blobNeed({ refs: [{ sha256: sha(body), variant: 'full' }] });
    assert.deepEqual(need.need, []);

    // The viewer's phone gets it on its next round.
    const phone = await device('viewer-phone-2', viewer);
    await phone.client.syncNow();
    assert.deepEqual((await phone.storage.get(storageKey))?.body, body);
  });

  it('refuses a user who cannot read the photo', async () => {
    const outsider = new HttpSyncTransport({ baseUrl, getToken: () => stranger.token });
    const ref = { sha256: uploaded.sha256, variant: 'full' as const };
    const got = await outsider.blobGet({ refs: [ref] });
    assert.deepEqual(got.blobs, []);
    assert.deepEqual(got.refused, [{ ...ref, reason: 'not found' }]);
    assert.deepEqual((await outsider.blobNeed({ refs: [ref] })).need, []);

    // Its own device's attempt yields nothing either.
    const theirs = await device('stranger-phone', stranger);
    await theirs.client.syncNow();
    assert.equal(await theirs.inner.collection('attachments').findById(uploaded._id), null);
    const r = await syncBlobs(theirs.blobs, theirs.transport);
    assert.equal(r.fetched, 0);

    await request(server).post('/api/sync/blobs/get').send({ refs: [ref] }).expect(401);
    await request(server).post('/api/sync/blobs/get').set(auth(owner)).send({}).expect(400);
  });

  it('rejects pushed bytes whose hash does not match, and never stores them', async () => {
    // A photo document on the hub whose bytes are missing (as after a lost upload).
    const mac = await device('owner-mac-2', owner);
    await mac.client.syncNow();
    const body = stripImageMetadata(jpegWithExif(90, 70), 'image/jpeg');
    const key = `attachments/${randomUUID()}.jpg`;
    await mac.store.collection('attachments').create({
      taskId, subtaskPath: [], role: 'general', storageKey: key, thumbKey: key, contentType: 'image/jpeg',
      width: 90, height: 70, bytes: body.length, sha256: sha(body), thumbSha256: sha(body), createdBy: owner.userId,
    });
    await mac.engine.syncWith(mac.transport);
    const ref = { sha256: sha(body), variant: 'full' as const };
    assert.deepEqual((await mac.transport.blobNeed({ refs: [ref] })).need, [ref]);

    const wrong = stripImageMetadata(jpegWithExif(91, 70), 'image/jpeg');
    const put = await mac.transport.blobPut({ blobs: [{ ...ref, contentType: 'image/jpeg', data: wrong.toString('base64') }] });
    assert.deepEqual(put.stored, []);
    assert.equal(put.rejected[0]?.reason, 'hash mismatch');
    assert.equal(await hubStorage.get(key), null);

    // Unstripped bytes are refused too, whatever hash is claimed.
    const raw = jpegWithExif(90, 70);
    const dirty = await mac.transport.blobPut({ blobs: [{ sha256: sha(raw), variant: 'full', contentType: 'image/jpeg', data: raw.toString('base64') }] });
    assert.equal(dirty.rejected[0]?.reason, 'carries metadata');

    const right = await mac.transport.blobPut({ blobs: [{ ...ref, contentType: 'image/jpeg', data: body.toString('base64') }] });
    assert.deepEqual(right.stored, [ref]);
    assert.deepEqual((await hubStorage.get(key))?.body, body);
  });
});
