import { before, after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request, { serve } from './helpers/http.js';
import type { Express } from 'express';
import { waitForNewestToken } from './helpers/testEmail.js';

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-jwt-secret-for-ci-only';
process.env.SERVE_CLIENT = 'false';

let mongo: MongoMemoryServer;
let app: Express;

before(async () => {
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  const { createApp } = await import('../src/app.js');
  app = await serve(await createApp({ connect: true, startWorker: false }));
});

after(async () => {
  const { stopEmbeddingWorker } = await import('../src/services/embeddingQueue.js');
  stopEmbeddingWorker();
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

async function invite(
  ownerToken: string,
  invitee: { token: string; email: string },
  projectId: string,
  role: 'editor' | 'executor' | 'viewer'
) {
  const res = await request(app)
    .post(`/api/projects/${projectId}/collaborators`)
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({ email: invitee.email, role })
    .expect(201);
  await request(app)
    .post(`/api/invites/${res.body.invite._id}/accept`)
    .set('Authorization', `Bearer ${invitee.token}`)
    .expect(200);
}

async function createProject(token: string, name: string) {
  const res = await request(app).post('/api/projects').set('Authorization', `Bearer ${token}`).send({ name }).expect(201);
  return res.body.project._id as string;
}

type Line = {
  _id: string;
  description: string;
  quantity: number;
  unitPrice: number;
  status?: string;
  actualUnitPrice?: number;
  purchasedBy?: string;
  purchasedAt?: string;
  unit?: string;
  store?: string;
  category?: string;
};

function auth(token: string) {
  return { Authorization: `Bearer ${token}` };
}

describe('shopping: material lines as items', () => {
  it('creates a shopping list whose progress follows its items', async () => {
    const alice = await registerAndVerify('shop-progress@example.com');
    const projectId = await createProject(alice.token, 'Household');

    const created = await request(app)
      .post('/api/tasks')
      .set(auth(alice.token))
      .send({ title: 'Groceries', projectId, kind: 'shopping' })
      .expect(201);
    const taskId = created.body.task._id as string;
    assert.equal(created.body.task.kind, 'shopping');
    assert.equal(created.body.task.percentComplete, 0);

    const ids: string[] = [];
    for (const description of ['Milk', 'Eggs', 'Bread', 'Apples']) {
      const res = await request(app)
        .post(`/api/tasks/${taskId}/materials`)
        .set(auth(alice.token))
        .send({ description, quantity: 1, unit: 'pcs' })
        .expect(201);
      ids.push(res.body.lineId);
      assert.ok(res.body.task.materials.some((line: Line) => line._id === res.body.lineId));
    }

    const bought = await request(app)
      .patch(`/api/tasks/${taskId}/materials/${ids[0]}`)
      .set(auth(alice.token))
      .send({ status: 'purchased' })
      .expect(200);
    const milk = (bought.body.task.materials as Line[]).find((line) => line._id === ids[0])!;
    assert.equal(milk.status, 'purchased');
    assert.equal(milk.purchasedBy, alice.userId);
    assert.ok(milk.purchasedAt);
    assert.equal(bought.body.task.percentComplete, 25);

    await request(app)
      .patch(`/api/tasks/${taskId}/materials/${ids[1]}`)
      .set(auth(alice.token))
      .send({ status: 'on_hand' })
      .expect(200);
    const afterOnHand = await request(app).get(`/api/tasks/${taskId}`).set(auth(alice.token)).expect(200);
    assert.equal(afterOnHand.body.task.percentComplete, 50);
    // A shopping list is never closed by its items: Finish trip does that.
    assert.notEqual(afterOnHand.body.task.status, 'done');

    const unbought = await request(app)
      .patch(`/api/tasks/${taskId}/materials/${ids[0]}`)
      .set(auth(alice.token))
      .send({ status: 'needed' })
      .expect(200);
    const milkAgain = (unbought.body.task.materials as Line[]).find((line) => line._id === ids[0])!;
    assert.equal(milkAgain.status, undefined);
    assert.equal(milkAgain.purchasedBy, undefined);
    assert.equal(milkAgain.purchasedAt, undefined);
    assert.equal(unbought.body.task.percentComplete, 25);

    const removed = await request(app)
      .delete(`/api/tasks/${taskId}/materials/${ids[3]}`)
      .set(auth(alice.token))
      .expect(200);
    assert.equal(removed.body.task.materials.length, 3);

    await request(app).patch(`/api/tasks/${taskId}/materials/000000000000000000000000`).set(auth(alice.token)).send({ status: 'purchased' }).expect(404);
  });

  it('does not lose concurrent check-offs', async () => {
    const alice = await registerAndVerify('shop-concurrent@example.com');
    const projectId = await createProject(alice.token, 'Concurrent');
    const created = await request(app)
      .post('/api/tasks')
      .set(auth(alice.token))
      .send({
        title: 'Big shop',
        projectId,
        kind: 'shopping',
        materials: Array.from({ length: 12 }, (_, i) => ({ description: `Item ${i}`, quantity: 1, unitPrice: 1 })),
      })
      .expect(201);
    const taskId = created.body.task._id as string;
    const lineIds = (created.body.task.materials as Line[]).map((line) => line._id);

    await Promise.all(
      lineIds.map((lineId) =>
        request(app)
          .patch(`/api/tasks/${taskId}/materials/${lineId}`)
          .set(auth(alice.token))
          .send({ status: 'purchased' })
          .expect(200)
      )
    );
    const after = await request(app).get(`/api/tasks/${taskId}`).set(auth(alice.token)).expect(200);
    assert.ok((after.body.task.materials as Line[]).every((line) => line.status === 'purchased'));
    assert.equal(after.body.task.percentComplete, 100);
  });

  it('keeps shopping fields when an older client saves the whole list', async () => {
    const alice = await registerAndVerify('shop-wholelist@example.com');
    const projectId = await createProject(alice.token, 'Roof');
    const created = await request(app)
      .post('/api/tasks')
      .set(auth(alice.token))
      .send({ title: 'Replace shingles', projectId })
      .expect(201);
    const taskId = created.body.task._id as string;
    const added = await request(app)
      .post(`/api/tasks/${taskId}/materials`)
      .set(auth(alice.token))
      .send({ description: 'Shingles', quantity: 4, unit: 'bundle', unitPrice: 30, store: 'Home Depot', category: 'Roofing' })
      .expect(201);
    const bare = await request(app)
      .post(`/api/tasks/${taskId}/materials`)
      .set(auth(alice.token))
      .send({ description: 'Chalk line' })
      .expect(201);
    assert.equal(
      bare.body.task.materials.find((l: { _id: string }) => l._id === bare.body.lineId).quantity,
      1,
      'an item added without a quantity is one, not none'
    );
    await request(app).delete(`/api/tasks/${taskId}/materials/${bare.body.lineId}`).set(auth(alice.token)).expect(200);
    const lineId = added.body.lineId as string;
    await request(app)
      .patch(`/api/tasks/${taskId}/materials/${lineId}`)
      .set(auth(alice.token))
      .send({ status: 'purchased', actualUnitPrice: 32.5 })
      .expect(200);

    // What today's web editor sends: only description, quantity, unitPrice.
    const saved = await request(app)
      .patch(`/api/tasks/${taskId}`)
      .set(auth(alice.token))
      .send({
        materials: [
          { _id: lineId, description: 'Shingles (30-year)', quantity: 5, unitPrice: 30 },
          { description: 'Roofing nails', quantity: 2.5, unitPrice: 8 },
        ],
      })
      .expect(200);
    const lines = saved.body.task.materials as Line[];
    const shingles = lines.find((line) => line._id === lineId)!;
    assert.equal(shingles.description, 'Shingles (30-year)');
    assert.equal(shingles.quantity, 5);
    assert.equal(shingles.status, 'purchased');
    assert.equal(shingles.actualUnitPrice, 32.5);
    assert.equal(shingles.store, 'Home Depot');
    assert.equal(shingles.unit, 'bundle');
    assert.equal(shingles.purchasedBy, alice.userId);
    const nails = lines.find((line) => line.description === 'Roofing nails')!;
    assert.equal(nails.quantity, 2.5, 'decimal quantities are kept');
    assert.equal(nails.status, undefined);

    // null clears a field.
    const cleared = await request(app)
      .patch(`/api/tasks/${taskId}`)
      .set(auth(alice.token))
      .send({ materials: [{ _id: lineId, description: 'Shingles (30-year)', quantity: 5, unitPrice: 30, store: null }, nails] })
      .expect(200);
    assert.equal((cleared.body.task.materials as Line[]).find((line) => line._id === lineId)!.store, undefined);

    // Project tracking splits spent from still-to-buy: 5 × 32.5 spent, 2.5 × 8 remaining.
    const tracking = await request(app).get(`/api/projects/${projectId}/tracking`).set(auth(alice.token)).expect(200);
    const totals = tracking.body.tracking.trackingRollup ?? tracking.body.tracking.totals;
    assert.equal(totals.materialsSpent, 162.5);
    assert.equal(totals.materialsRemaining, 20);
    assert.equal(totals.materialsTotal, 182.5);
  });

  it('works on subtask lines', async () => {
    const alice = await registerAndVerify('shop-subtask@example.com');
    const projectId = await createProject(alice.token, 'Roof 2');
    const created = await request(app)
      .post('/api/tasks')
      .set(auth(alice.token))
      .send({ title: 'Fix roof', projectId, subtasks: [{ title: 'Flashing' }] })
      .expect(201);
    const taskId = created.body.task._id as string;
    const subtaskId = created.body.task.subtasks[0]._id as string;
    const added = await request(app)
      .post(`/api/tasks/${taskId}/materials?path=${subtaskId}`)
      .set(auth(alice.token))
      .send({ description: 'Step flashing', quantity: 10 })
      .expect(201);
    assert.equal(added.body.task.materials.length, 0);
    assert.equal(added.body.task.subtasks[0].materials.length, 1);
    const updated = await request(app)
      .patch(`/api/tasks/${taskId}/materials/${added.body.lineId}?path=${subtaskId}`)
      .set(auth(alice.token))
      .send({ status: 'purchased' })
      .expect(200);
    assert.equal(updated.body.task.subtasks[0].materials[0].status, 'purchased');
    await request(app)
      .post(`/api/tasks/${taskId}/materials?path=000000000000000000000000`)
      .set(auth(alice.token))
      .send({ description: 'x' })
      .expect(404);
  });

  it('lets an executor work the list but not change it', async () => {
    const alice = await registerAndVerify('shop-owner@example.com');
    const bob = await registerAndVerify('shop-executor@example.com');
    const carol = await registerAndVerify('shop-viewer@example.com');
    const projectId = await createProject(alice.token, 'Shared household');
    await invite(alice.token, bob, projectId, 'executor');
    await invite(alice.token, carol, projectId, 'viewer');
    const created = await request(app)
      .post('/api/tasks')
      .set(auth(alice.token))
      .send({ title: 'Groceries', projectId, kind: 'shopping', materials: [{ description: 'Milk', quantity: 1, unitPrice: 2 }] })
      .expect(201);
    const taskId = created.body.task._id as string;
    const lineId = created.body.task.materials[0]._id as string;

    const bobBuys = await request(app)
      .patch(`/api/tasks/${taskId}/materials/${lineId}`)
      .set(auth(bob.token))
      .send({ status: 'purchased', actualUnitPrice: 2.2 })
      .expect(200);
    assert.equal(bobBuys.body.task.materials[0].purchasedBy, bob.userId);

    await request(app).patch(`/api/tasks/${taskId}/materials/${lineId}`).set(auth(bob.token)).send({ description: 'Oat milk' }).expect(403);
    await request(app).post(`/api/tasks/${taskId}/materials`).set(auth(bob.token)).send({ description: 'Eggs' }).expect(403);
    await request(app).delete(`/api/tasks/${taskId}/materials/${lineId}`).set(auth(bob.token)).expect(403);
    await request(app).patch(`/api/tasks/${taskId}/materials/${lineId}`).set(auth(carol.token)).send({ status: 'needed' }).expect(403);
  });

  it('rejects bad input', async () => {
    const alice = await registerAndVerify('shop-validate@example.com');
    const projectId = await createProject(alice.token, 'Validate');
    const created = await request(app).post('/api/tasks').set(auth(alice.token)).send({ title: 'List', projectId }).expect(201);
    const taskId = created.body.task._id as string;
    await request(app).post(`/api/tasks/${taskId}/materials`).set(auth(alice.token)).send({ description: '  ' }).expect(400);
    await request(app).post(`/api/tasks/${taskId}/materials`).set(auth(alice.token)).send({ description: 'x', status: 'stolen' }).expect(400);
    await request(app).post(`/api/tasks/${taskId}/materials`).set(auth(alice.token)).send({ description: 'x', quantity: -1 }).expect(400);
    const added = await request(app)
      .post(`/api/tasks/${taskId}/materials`)
      .set(auth(alice.token))
      .send({ description: 'Link', url: 'javascript:alert(1)' })
      .expect(201);
    assert.equal(added.body.task.materials[0].url, undefined, 'only http(s) links are kept');
    await request(app).patch(`/api/tasks/${taskId}/materials/${added.body.lineId}`).set(auth(alice.token)).send({}).expect(400);
  });
});
