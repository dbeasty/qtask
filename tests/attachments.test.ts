/**
 * Task photos (docs/Shopping_Plan.md §3.5, Phase 3): the permission matrix, metadata stripping on
 * the way in, type sniffing, and the cascade that removes photos (and their stored bytes) with
 * the task, subtask or material line they belong to.
 *
 * Runs on any data backend (QTASK_TEST_BACKEND=kdb) and storage backend (STORAGE_BACKEND=kdb);
 * by default MongoDB + local disk.
 */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request, { serve } from './helpers/http.js';
import type { Express } from 'express';
import { waitForNewestToken } from './helpers/testEmail.js';
import { jpegWithExif, pngWithText, SECRET, webpWithExif } from './helpers/testImages.ts';

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-jwt-secret-for-ci-only';
process.env.SERVE_CLIENT = 'false';
process.env.PHOTO_MAX_BYTES = '65536';
process.env.PHOTO_MAX_THUMB_BYTES = '16384';

let mongo: MongoMemoryServer;
let app: Express;
let storageRoot: string;
let testStorage: import('./helpers/testObjectStorage.ts').TestObjectStorage;
let storage: import('../src/services/storage/types.js').ObjectStorage;
let attachmentDocs: () => import('../src/data/types.js').Collection<import('../src/data/documents.js').AttachmentDoc>;

before(async () => {
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  storageRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'qtask-photos-'));
  const { createTestObjectStorage } = await import('./helpers/testObjectStorage.ts');
  const { setObjectStorageForTests } = await import('../src/services/storage/index.js');
  testStorage = await createTestObjectStorage(storageRoot, Number(process.env.KDB_TEST_PORT_STORAGE_PHOTOS ?? 7924));
  storage = testStorage.storage;
  setObjectStorageForTests(storage);
  const { createApp } = await import('../src/app.js');
  app = await serve(await createApp({ connect: true, startWorker: false }));
  const { collection } = await import('../src/data/index.js');
  attachmentDocs = () => collection('attachments');
});

after(async () => {
  const { stopEmbeddingWorker } = await import('../src/services/embeddingQueue.js');
  stopEmbeddingWorker();
  const { setObjectStorageForTests } = await import('../src/services/storage/index.js');
  setObjectStorageForTests(null);
  await testStorage.stop();
  await fs.rm(storageRoot, { recursive: true, force: true });
  await mongoose.disconnect();
  await mongo.stop();
});

async function registerAndVerify(email: string, password = 'password1234') {
  const { testEmailOutbox } = await import('../src/services/emailService.js');
  const previous = testEmailOutbox.verification.length;
  await request(app).post('/api/auth/register').send({ email, password, acceptLegal: true }).expect(201);
  const token = await waitForNewestToken(() => testEmailOutbox.verification, previous);
  await request(app).post('/api/auth/verify-email').send({ token }).expect(200);
  const login = await request(app).post('/api/auth/login').send({ email, password }).expect(200);
  const me = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${login.body.token}`).expect(200);
  return { token: login.body.token as string, userId: me.body.user.id as string, email };
}

type User = Awaited<ReturnType<typeof registerAndVerify>>;

function auth(user: User) {
  return { Authorization: `Bearer ${user.token}` };
}

async function invite(owner: User, invitee: User, projectId: string, role: 'editor' | 'executor' | 'viewer') {
  const res = await request(app)
    .post(`/api/projects/${projectId}/collaborators`)
    .set(auth(owner))
    .send({ email: invitee.email, role })
    .expect(201);
  await request(app).post(`/api/invites/${res.body.invite._id}/accept`).set(auth(invitee)).expect(200);
}

async function createTask(user: User, body: Record<string, unknown>) {
  const res = await request(app).post('/api/tasks').set(auth(user)).send(body).expect(201);
  return res.body.task as {
    _id: string;
    materials: Array<{ _id: string }>;
    subtasks: Array<{ _id: string; materials?: Array<{ _id: string }>; subtasks?: Array<{ _id: string }> }>;
  };
}

type Upload = {
  role?: string;
  path?: string;
  materialLineId?: string;
  caption?: string;
  photo?: Buffer;
  thumb?: Buffer | null;
  contentType?: string;
};

function upload(user: User, taskId: string, options: Upload = {}) {
  const req = request(app).post(`/api/tasks/${taskId}/attachments`).set(auth(user));
  if (options.role) req.field('role', options.role);
  if (options.path) req.field('path', options.path);
  if (options.materialLineId) req.field('materialLineId', options.materialLineId);
  if (options.caption) req.field('caption', options.caption);
  req.attach('photo', options.photo ?? jpegWithExif(), { filename: 'photo.jpg', contentType: options.contentType ?? 'image/jpeg' });
  if (options.thumb !== null) {
    req.attach('thumb', options.thumb ?? jpegWithExif(32, 24), { filename: 'thumb.jpg', contentType: 'image/jpeg' });
  }
  return req;
}

/** The raw stored keys of a photo (the API never exposes them). */
async function keysOf(attachmentId: string) {
  const doc = await attachmentDocs().findById(attachmentId);
  assert.ok(doc, 'attachment document exists');
  return [doc.storageKey, doc.thumbKey];
}

async function assertGone(attachmentId: string, keys: string[]) {
  assert.equal(await attachmentDocs().findById(attachmentId), null, 'document removed');
  for (const key of keys) assert.equal(await storage.get(key), null, `bytes removed: ${key}`);
}

function binary(res: import('superagent').Response, callback: (err: Error | null, body: Buffer) => void) {
  const chunks: Buffer[] = [];
  res.on('data', (chunk: Buffer) => chunks.push(chunk));
  res.on('end', () => callback(null, Buffer.concat(chunks)));
}

describe('task photos', () => {
  let owner: User;
  let editor: User;
  let executor: User;
  let viewer: User;
  let outsider: User;
  let projectId: string;

  before(async () => {
    owner = await registerAndVerify('photo-owner@example.com');
    editor = await registerAndVerify('photo-editor@example.com');
    executor = await registerAndVerify('photo-executor@example.com');
    viewer = await registerAndVerify('photo-viewer@example.com');
    outsider = await registerAndVerify('photo-outsider@example.com');
    const res = await request(app).post('/api/projects').set(auth(owner)).send({ name: 'Roof' }).expect(201);
    projectId = res.body.project._id;
    await invite(owner, editor, projectId, 'editor');
    await invite(owner, executor, projectId, 'executor');
    await invite(owner, viewer, projectId, 'viewer');
  });

  it('stores a photo with its metadata stripped and serves it only to members', async () => {
    const task = await createTask(owner, { title: 'Fix the flashing', projectId });
    const res = await upload(owner, task._id, { role: 'reference', caption: 'old flashing' }).expect(201);
    const photo = res.body.attachment;
    assert.equal(photo.role, 'reference');
    assert.equal(photo.contentType, 'image/jpeg');
    assert.equal(photo.width, 64);
    assert.equal(photo.height, 48);
    assert.equal(photo.caption, 'old flashing');
    assert.equal(photo.createdBy, owner.userId);
    assert.match(photo.sha256, /^[0-9a-f]{64}$/);
    assert.equal(photo.storageKey, undefined, 'storage keys stay private');

    for (const variant of ['file', 'thumb']) {
      const served = await request(app)
        .get(`/api/attachments/${photo._id}/${variant}`)
        .set(auth(viewer))
        .buffer(true)
        .parse(binary)
        .expect(200);
      assert.equal(served.headers['content-type'], 'image/jpeg');
      assert.match(served.headers['cache-control'], /private/);
      const body = served.body as Buffer;
      assert.deepEqual([...body.subarray(0, 2)], [0xff, 0xd8]);
      assert.ok(!body.includes(Buffer.from(SECRET)), `${variant}: GPS/EXIF removed`);
      assert.ok(!body.includes(Buffer.from('Exif\0')), `${variant}: no EXIF segment`);
    }

    // The bytes at rest are stripped too, not just the response.
    const [storageKey, thumbKey] = await keysOf(photo._id);
    for (const key of [storageKey!, thumbKey!]) {
      const stored = await storage.get(key);
      assert.ok(stored && !stored.body.includes(Buffer.from(SECRET)));
    }

    // The web client shows them through blob: object URLs, which the page's CSP must allow.
    const health = await request(app).get('/health').expect(200);
    assert.match(health.headers['content-security-policy'] ?? '', /img-src 'self' data: blob:/);

    await request(app).get(`/api/attachments/${photo._id}/file`).expect(401);
    await request(app).get(`/api/attachments/${photo._id}/file`).set(auth(outsider)).expect(404);
    await request(app).get(`/api/attachments/${photo._id}`).set(auth(outsider)).expect(404);
    await request(app).get(`/api/tasks/${task._id}/attachments`).set(auth(outsider)).expect(404);
  });

  it('strips PNG and WebP metadata too', async () => {
    const task = await createTask(owner, { title: 'Formats', projectId });
    for (const [photo, type] of [[pngWithText(), 'image/png'], [webpWithExif(), 'image/webp']] as const) {
      const res = await upload(owner, task._id, { photo, thumb: null }).expect(201);
      assert.equal(res.body.attachment.contentType, type);
      const [key] = await keysOf(res.body.attachment._id);
      const stored = await storage.get(key!);
      assert.ok(stored);
      assert.equal(stored.contentType, type);
      assert.ok(!stored.body.includes(Buffer.from(SECRET)));
    }
  });

  it('rejects files that are not PNG, JPEG or WebP, whatever they claim to be', async () => {
    const task = await createTask(owner, { title: 'Sniffing', projectId });
    const fakes = [
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>'),
      Buffer.from('GIF89a\x01\x00\x01\x00'),
      Buffer.from('%PDF-1.7\n'),
      Buffer.from('just text'),
    ];
    for (const photo of fakes) {
      await upload(owner, task._id, { photo, contentType: 'image/jpeg', thumb: null }).expect(415);
    }
    // A real photo with a non-image thumbnail is refused as a whole.
    await upload(owner, task._id, { thumb: Buffer.from('<html>') }).expect(415);
    // Too large (PHOTO_MAX_BYTES=64 KiB in this file).
    const huge = Buffer.concat([jpegWithExif(), Buffer.alloc(70_000)]);
    await upload(owner, task._id, { photo: huge, thumb: null }).expect(413);
    await request(app).post(`/api/tasks/${task._id}/attachments`).set(auth(owner)).field('role', 'general').expect(400);
    await upload(owner, task._id, { role: 'selfie' }).expect(400);
    const list = await request(app).get(`/api/tasks/${task._id}/attachments`).set(auth(owner)).expect(200);
    assert.equal(list.body.attachments.length, 0, 'nothing stored by a refused upload');
  });

  it('enforces the role matrix', async () => {
    const task = await createTask(owner, { title: 'Matrix', projectId });

    // Viewer: reads only.
    for (const role of ['reference', 'purchased', 'receipt', 'location', 'progress', 'general']) {
      await upload(viewer, task._id, { role }).expect(403);
    }
    // Executor: purchased / receipt / location only.
    for (const role of ['reference', 'progress', 'general']) {
      await upload(executor, task._id, { role }).expect(403);
    }
    const mine: Record<string, string> = {};
    for (const role of ['purchased', 'receipt', 'location']) {
      mine[role] = (await upload(executor, task._id, { role }).expect(201)).body.attachment._id;
    }
    // Editor: anything.
    const editorPhoto = (await upload(editor, task._id, { role: 'progress' }).expect(201)).body.attachment._id as string;
    const ownerPhoto = (await upload(owner, task._id, { role: 'reference' }).expect(201)).body.attachment._id as string;

    const list = await request(app).get(`/api/tasks/${task._id}/attachments`).set(auth(viewer)).expect(200);
    assert.equal(list.body.attachments.length, 5);
    const receipts = await request(app).get(`/api/tasks/${task._id}/attachments?role=receipt`).set(auth(viewer)).expect(200);
    assert.deepEqual(receipts.body.attachments.map((a: { _id: string }) => a._id), [mine.receipt]);

    // Viewer cannot edit or delete anything.
    await request(app).patch(`/api/attachments/${ownerPhoto}`).set(auth(viewer)).send({ caption: 'x' }).expect(403);
    await request(app).delete(`/api/attachments/${ownerPhoto}`).set(auth(viewer)).expect(403);

    // Executor edits and deletes their own, never someone else's, and cannot upgrade a role.
    await request(app).patch(`/api/attachments/${mine.purchased}`).set(auth(executor)).send({ caption: 'right one?' }).expect(200);
    await request(app).patch(`/api/attachments/${mine.purchased}`).set(auth(executor)).send({ role: 'receipt' }).expect(200);
    await request(app).patch(`/api/attachments/${mine.purchased}`).set(auth(executor)).send({ role: 'reference' }).expect(403);
    await request(app).patch(`/api/attachments/${editorPhoto}`).set(auth(executor)).send({ caption: 'x' }).expect(403);
    await request(app).delete(`/api/attachments/${editorPhoto}`).set(auth(executor)).expect(403);
    const executorKeys = await keysOf(mine.location!);
    await request(app).delete(`/api/attachments/${mine.location}`).set(auth(executor)).expect(204);
    await assertGone(mine.location!, executorKeys);

    // Editor edits and deletes anyone's.
    const patched = await request(app)
      .patch(`/api/attachments/${mine.receipt}`)
      .set(auth(editor))
      .send({ role: 'general', caption: '  till slip ' })
      .expect(200);
    assert.equal(patched.body.attachment.role, 'general');
    assert.equal(patched.body.attachment.caption, 'till slip');
    const cleared = await request(app).patch(`/api/attachments/${mine.receipt}`).set(auth(editor)).send({ caption: null }).expect(200);
    assert.equal(cleared.body.attachment.caption, undefined);
    await request(app).delete(`/api/attachments/${mine.receipt}`).set(auth(editor)).expect(204);
    await request(app).delete(`/api/attachments/${ownerPhoto}`).set(auth(editor)).expect(204);

    // Outsider sees nothing.
    await upload(outsider, task._id, { role: 'general' }).expect(404);
    await request(app).patch(`/api/attachments/${editorPhoto}`).set(auth(outsider)).send({ caption: 'x' }).expect(404);
    await request(app).delete(`/api/attachments/${editorPhoto}`).set(auth(outsider)).expect(404);
  });

  it('attaches photos to subtasks and material lines and validates them', async () => {
    const task = await createTask(owner, {
      title: 'Shopping',
      projectId,
      materials: [{ description: 'Shingles', quantity: 4, unitPrice: 30 }],
      subtasks: [{ title: 'Gutter', materials: [{ description: 'Bracket', quantity: 2, unitPrice: 3 }] }],
    });
    const lineId = task.materials[0]!._id;
    const sub = task.subtasks[0]!;
    const subLineId = sub.materials![0]!._id;

    const onLine = (await upload(owner, task._id, { role: 'reference', materialLineId: lineId }).expect(201)).body.attachment;
    assert.equal(onLine.materialLineId, lineId);
    const onSub = (await upload(owner, task._id, { role: 'progress', path: sub._id }).expect(201)).body.attachment;
    assert.deepEqual(onSub.subtaskPath, [sub._id]);
    const onSubLine = (await upload(executor, task._id, { role: 'purchased', path: sub._id, materialLineId: subLineId }).expect(201)).body.attachment;

    await upload(owner, task._id, { materialLineId: 'nope' }).expect(400);
    await upload(owner, task._id, { path: 'missing-subtask' }).expect(400);
    // A line of the subtask is not a line of the task.
    await upload(owner, task._id, { materialLineId: subLineId }).expect(400);

    const byLine = await request(app).get(`/api/tasks/${task._id}/attachments?materialLineId=${lineId}`).set(auth(viewer)).expect(200);
    assert.deepEqual(byLine.body.attachments.map((a: { _id: string }) => a._id), [onLine._id]);
    const bySub = await request(app).get(`/api/tasks/${task._id}/attachments?path=${sub._id}`).set(auth(viewer)).expect(200);
    assert.deepEqual(bySub.body.attachments.map((a: { _id: string }) => a._id).sort(), [onSub._id, onSubLine._id].sort());
    const topOnly = await request(app).get(`/api/tasks/${task._id}/attachments?path=`).set(auth(viewer)).expect(200);
    assert.deepEqual(topOnly.body.attachments.map((a: { _id: string }) => a._id), [onLine._id]);
  });

  describe('cascade', () => {
    it('deleting a material line removes its photos and bytes', async () => {
      const task = await createTask(owner, {
        title: 'Line cascade',
        projectId,
        materials: [
          { description: 'Milk', quantity: 1, unitPrice: 1 },
          { description: 'Eggs', quantity: 1, unitPrice: 1 },
        ],
      });
      const [milk, eggs] = task.materials;
      const milkPhoto = (await upload(owner, task._id, { role: 'reference', materialLineId: milk!._id }).expect(201)).body.attachment._id;
      const eggPhoto = (await upload(owner, task._id, { role: 'reference', materialLineId: eggs!._id }).expect(201)).body.attachment._id;
      const taskPhoto = (await upload(owner, task._id, { role: 'general' }).expect(201)).body.attachment._id;
      const milkKeys = await keysOf(milkPhoto);
      const eggKeys = await keysOf(eggPhoto);

      await request(app).delete(`/api/tasks/${task._id}/materials/${milk!._id}`).set(auth(owner)).expect(200);
      await assertGone(milkPhoto, milkKeys);

      // An old client saving the whole list without the line drops it the same way.
      await request(app).patch(`/api/tasks/${task._id}`).set(auth(owner)).send({ materials: [] }).expect(200);
      await assertGone(eggPhoto, eggKeys);

      assert.ok(await attachmentDocs().findById(taskPhoto), 'the task photo stays');
    });

    it('finishing a shopping trip keeps the photos of the lines it moves to history', async () => {
      const task = await createTask(owner, {
        title: 'Trip photos',
        projectId,
        materials: [
          { description: 'Shingles', quantity: 1, unitPrice: 1 },
          { description: 'Nails', quantity: 1, unitPrice: 1 },
        ],
      });
      const [shingles, nails] = task.materials;
      const bought = (await upload(owner, task._id, { role: 'purchased', materialLineId: shingles!._id }).expect(201)).body
        .attachment._id;
      const captioned = (
        await upload(owner, task._id, { role: 'reference', materialLineId: shingles!._id, caption: 'This colour' }).expect(201)
      ).body.attachment._id;
      const stillNeeded = (await upload(owner, task._id, { role: 'reference', materialLineId: nails!._id }).expect(201)).body
        .attachment._id;

      await request(app)
        .patch(`/api/tasks/${task._id}/materials/${shingles!._id}`)
        .set(auth(owner))
        .send({ status: 'purchased' })
        .expect(200);
      await request(app).post(`/api/tasks/${task._id}/shopping/finish-trip`).set(auth(owner)).send({}).expect(200);

      const boughtDoc = await attachmentDocs().findById(bought);
      assert.ok(boughtDoc, 'the purchased photo stays');
      assert.equal(boughtDoc.materialLineId, undefined, 'unlinked from the finished line');
      assert.equal(boughtDoc.caption, 'Shingles', 'takes the line description as caption');
      for (const key of await keysOf(bought)) assert.ok(await storage.get(key), 'bytes kept');
      assert.equal((await attachmentDocs().findById(captioned))?.caption, 'This colour', 'an existing caption is kept');
      assert.equal((await attachmentDocs().findById(stillNeeded))?.materialLineId, nails!._id, 'other lines untouched');
    });

    it('deleting a subtask removes its (and its descendants\') photos and bytes; moving one keeps them', async () => {
      const task = await createTask(owner, {
        title: 'Subtask cascade',
        projectId,
        subtasks: [
          { title: 'Tear off', subtasks: [{ title: 'Old nails' }] },
          { title: 'Lay felt' },
        ],
      });
      const [tearOff, layFelt] = task.subtasks;
      const nails = tearOff!.subtasks![0]!;
      const onTearOff = (await upload(owner, task._id, { role: 'progress', path: tearOff!._id }).expect(201)).body.attachment._id;
      const onNails = (await upload(owner, task._id, { role: 'progress', path: `${tearOff!._id},${nails._id}` }).expect(201)).body.attachment._id;
      const onFelt = (await upload(owner, task._id, { role: 'progress', path: layFelt!._id }).expect(201)).body.attachment._id;

      // Move "Old nails" under "Lay felt": its photo follows.
      await request(app)
        .post(`/api/tasks/${task._id}/subtasks/move`)
        .set(auth(owner))
        .send({ fromPath: [tearOff!._id, nails._id], toParentPath: [layFelt!._id] })
        .expect(200);
      const moved = await attachmentDocs().findById(onNails);
      assert.deepEqual(moved?.subtaskPath, [layFelt!._id, nails._id]);

      const tearOffKeys = await keysOf(onTearOff);
      await request(app).delete(`/api/tasks/${task._id}/subtasks?path=${tearOff!._id}`).set(auth(owner)).expect(204);
      await assertGone(onTearOff, tearOffKeys);
      assert.ok(await attachmentDocs().findById(onNails), 'the moved subtask kept its photo');

      const feltKeys = [...(await keysOf(onFelt)), ...(await keysOf(onNails))];
      await request(app).delete(`/api/tasks/${task._id}/subtasks?path=${layFelt!._id}`).set(auth(owner)).expect(204);
      await assertGone(onFelt, feltKeys.slice(0, 2));
      await assertGone(onNails, feltKeys.slice(2));
    });

    it('promoting a subtask takes its photos to the new task', async () => {
      const task = await createTask(owner, { title: 'Promote', projectId, subtasks: [{ title: 'Chimney' }] });
      const chimney = task.subtasks[0]!;
      const photo = (await upload(owner, task._id, { role: 'progress', path: chimney._id }).expect(201)).body.attachment._id;
      const res = await request(app).post(`/api/tasks/${task._id}/subtasks/promote?path=${chimney._id}`).set(auth(owner)).expect(200);
      const promotedId = res.body.promotedTask._id as string;
      const doc = await attachmentDocs().findById(photo);
      assert.equal(doc?.taskId, promotedId);
      assert.deepEqual(doc?.subtaskPath, []);
      const list = await request(app).get(`/api/tasks/${promotedId}/attachments`).set(auth(viewer)).expect(200);
      assert.equal(list.body.attachments.length, 1);
    });

    it('deleting a task removes all its photos and bytes', async () => {
      const task = await createTask(owner, {
        title: 'Task cascade',
        projectId,
        materials: [{ description: 'Felt', quantity: 1, unitPrice: 1 }],
        subtasks: [{ title: 'Ridge' }],
      });
      const ids = [
        (await upload(owner, task._id, { role: 'general' }).expect(201)).body.attachment._id,
        (await upload(owner, task._id, { role: 'reference', materialLineId: task.materials[0]!._id }).expect(201)).body.attachment._id,
        (await upload(owner, task._id, { role: 'progress', path: task.subtasks[0]!._id }).expect(201)).body.attachment._id,
      ] as string[];
      const keys = await Promise.all(ids.map(keysOf));
      await request(app).delete(`/api/tasks/${task._id}`).set(auth(owner)).expect(204);
      for (const [index, id] of ids.entries()) await assertGone(id, keys[index]!);
    });

    it('deleting a task but keeping its children hands each child its photos', async () => {
      const task = await createTask(owner, {
        title: 'Keep children',
        projectId,
        subtasks: [{ title: 'Left side', subtasks: [{ title: 'Valley' }] }],
      });
      const left = task.subtasks[0]!;
      const valley = left.subtasks![0]!;
      const own = (await upload(owner, task._id).expect(201)).body.attachment._id as string;
      const onLeft = (await upload(owner, task._id, { role: 'progress', path: left._id }).expect(201)).body.attachment._id as string;
      const onValley = (await upload(owner, task._id, { role: 'progress', path: `${left._id},${valley._id}` }).expect(201)).body.attachment._id as string;
      const ownKeys = await keysOf(own);
      await request(app).delete(`/api/tasks/${task._id}?keepChildren=true`).set(auth(owner)).expect((r) => assert.ok(r.status < 300, String(r.status)));
      await assertGone(own, ownKeys);
      const leftDoc = await attachmentDocs().findById(onLeft);
      const valleyDoc = await attachmentDocs().findById(onValley);
      assert.ok(leftDoc && valleyDoc);
      assert.notEqual(leftDoc.taskId, task._id);
      assert.deepEqual(leftDoc.subtaskPath, []);
      assert.equal(valleyDoc.taskId, leftDoc.taskId);
      assert.deepEqual(valleyDoc.subtaskPath, [valley._id]);
    });

    it('deleting a project removes the photos of the tasks it deletes', async () => {
      const res = await request(app).post('/api/projects').set(auth(owner)).send({ name: 'Short-lived' }).expect(201);
      const task = await createTask(owner, { title: 'Doomed', projectId: res.body.project._id });
      const photo = (await upload(owner, task._id).expect(201)).body.attachment._id as string;
      const keys = await keysOf(photo);
      await request(app).delete(`/api/projects/${res.body.project._id}`).set(auth(owner)).expect((r) => {
        assert.ok(r.status === 200 || r.status === 204, `project delete: ${r.status}`);
      });
      await assertGone(photo, keys);
    });
  });
});
