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

function auth(token: string) {
  return { Authorization: `Bearer ${token}` };
}

async function invite(
  ownerToken: string,
  invitee: { token: string; email: string },
  projectId: string,
  role: 'editor' | 'executor' | 'viewer'
) {
  const res = await request(app)
    .post(`/api/projects/${projectId}/collaborators`)
    .set(auth(ownerToken))
    .send({ email: invitee.email, role })
    .expect(201);
  await request(app).post(`/api/invites/${res.body.invite._id}/accept`).set(auth(invitee.token)).expect(200);
}

async function createProject(token: string, name: string) {
  const res = await request(app).post('/api/projects').set(auth(token)).send({ name }).expect(201);
  return res.body.project._id as string;
}

async function createTask(token: string, body: Record<string, unknown>) {
  const res = await request(app).post('/api/tasks').set(auth(token)).send(body).expect(201);
  return res.body.task as { _id: string };
}

async function addItem(token: string, taskId: string, body: Record<string, unknown>) {
  const res = await request(app).post(`/api/tasks/${taskId}/materials`).set(auth(token)).send(body).expect(201);
  return res.body.lineId as string;
}

function check(token: string, taskId: string, lineId: string, purchasedAt: string) {
  return request(app)
    .patch(`/api/tasks/${taskId}/materials/${lineId}`)
    .set(auth(token))
    .send({ status: 'purchased', purchasedAt })
    .expect(200);
}

type Store = {
  _id: string;
  projectId: string | null;
  name: string;
  geo?: { lat: number; lng: number };
  categoryOrder: string[];
  categoryOrderManual: boolean;
  tripCount: number;
  address?: string;
};

describe('stores: CRUD and permissions', () => {
  it('follows the project role: viewers read, executors use, editors manage', async () => {
    const owner = await registerAndVerify('stores-owner@example.com');
    const editor = await registerAndVerify('stores-editor@example.com');
    const executor = await registerAndVerify('stores-executor@example.com');
    const viewer = await registerAndVerify('stores-viewer@example.com');
    const outsider = await registerAndVerify('stores-outsider@example.com');
    const projectId = await createProject(owner.token, 'Household');
    await invite(owner.token, editor, projectId, 'editor');
    await invite(owner.token, executor, projectId, 'executor');
    await invite(owner.token, viewer, projectId, 'viewer');

    // Editors add stores with details; executors and viewers cannot.
    const created = await request(app)
      .post(`/api/projects/${projectId}/stores`)
      .set(auth(editor.token))
      .send({ name: 'Home Depot — Main St', address: '1 Main St', notes: 'Lumber yard outside' })
      .expect(201);
    const store = created.body.store as Store;
    assert.equal(store.projectId, projectId);
    assert.equal(store.address, '1 Main St');
    await request(app).post(`/api/projects/${projectId}/stores`).set(auth(executor.token)).send({ name: 'X' }).expect(403);
    await request(app).post(`/api/projects/${projectId}/stores`).set(auth(viewer.token)).send({ name: 'X' }).expect(403);
    // Names are unique per project, case-insensitively.
    await request(app)
      .post(`/api/projects/${projectId}/stores`)
      .set(auth(owner.token))
      .send({ name: '  home depot — MAIN st ' })
      .expect(409);

    // Everyone in the project reads; outsiders get 404.
    const listed = await request(app).get(`/api/projects/${projectId}/stores`).set(auth(viewer.token)).expect(200);
    assert.deepEqual(listed.body.stores.map((s: Store) => s.name), ['Home Depot — Main St']);
    await request(app).get(`/api/projects/${projectId}/stores`).set(auth(outsider.token)).expect(404);
    await request(app).get(`/api/stores/${store._id}`).set(auth(outsider.token)).expect(404);
    const all = await request(app).get('/api/stores').set(auth(executor.token)).expect(200);
    assert.equal(all.body.stores.length, 1);
    assert.equal(all.body.stores[0].projectName, 'Household');

    // Editing is for editors.
    await request(app).patch(`/api/stores/${store._id}`).set(auth(executor.token)).send({ notes: 'x' }).expect(403);
    const patched = await request(app)
      .patch(`/api/stores/${store._id}`)
      .set(auth(editor.token))
      .send({ notes: null, categoryOrder: ['Lumber', 'Roofing', 'lumber', ' Paint '] })
      .expect(200);
    assert.equal(patched.body.store.notes, undefined);
    assert.deepEqual(patched.body.store.categoryOrder, ['Lumber', 'Roofing', 'Paint']);
    assert.equal(patched.body.store.categoryOrderManual, true);

    // "I'm here now" is for anyone shopping (executor+), never viewers.
    await request(app).put(`/api/stores/${store._id}/here`).set(auth(viewer.token)).send({ lat: 1, lng: 2 }).expect(403);
    await request(app).put(`/api/stores/${store._id}/here`).set(auth(executor.token)).send({ lat: 91, lng: 2 }).expect(400);
    const here = await request(app)
      .put(`/api/stores/${store._id}/here`)
      .set(auth(executor.token))
      .send({ lat: 59.33, lng: 18.06, accuracy: 12 })
      .expect(200);
    assert.deepEqual(here.body.store.geo, { lat: 59.33, lng: 18.06 });
    const cleared = await request(app).delete(`/api/stores/${store._id}/here`).set(auth(executor.token)).expect(200);
    assert.equal(cleared.body.store.geo, undefined);

    // Locations: executors record, viewers read.
    await request(app)
      .put(`/api/stores/${store._id}/locations`)
      .set(auth(viewer.token))
      .send({ item: 'Roofing nails', aisle: '24' })
      .expect(403);
    const recorded = await request(app)
      .put(`/api/stores/${store._id}/locations`)
      .set(auth(executor.token))
      .send({ item: '  Roofing   Nails ', aisle: '24', section: 'Roofing', bay: 'B4' })
      .expect(200);
    assert.equal(recorded.body.location.itemKey, 'roofing nails');
    assert.equal(recorded.body.location.updatedBy, executor.userId);
    // Upsert by item key: same item, new detail; a null clears a field.
    const updated = await request(app)
      .put(`/api/stores/${store._id}/locations`)
      .set(auth(editor.token))
      .send({ item: 'roofing nails', bay: null, note: 'behind the tarps' })
      .expect(200);
    assert.equal(updated.body.location._id, recorded.body.location._id);
    assert.equal(updated.body.location.aisle, '24');
    assert.equal(updated.body.location.bay, undefined);
    assert.equal(updated.body.location.note, 'behind the tarps');
    assert.equal(updated.body.location.updatedBy, editor.userId);

    const lookup = await request(app)
      .get(`/api/stores/${store._id}/locations/lookup`)
      .query({ item: 'ROOFING NAILS' })
      .set(auth(viewer.token))
      .expect(200);
    assert.equal(lookup.body.location.section, 'Roofing');
    const missing = await request(app)
      .get(`/api/stores/${store._id}/locations/lookup`)
      .query({ item: 'tarp' })
      .set(auth(viewer.token))
      .expect(200);
    assert.equal(missing.body.location, null);
    const list = await request(app).get(`/api/stores/${store._id}/locations`).set(auth(viewer.token)).expect(200);
    assert.equal(list.body.locations.length, 1);
    await request(app).get(`/api/stores/${store._id}/locations`).set(auth(outsider.token)).expect(404);

    await request(app).delete(`/api/stores/${store._id}/locations`).query({ item: 'roofing nails' }).set(auth(viewer.token)).expect(403);
    await request(app).delete(`/api/stores/${store._id}/locations`).query({ item: 'roofing nails' }).set(auth(executor.token)).expect(204);
    await request(app).delete(`/api/stores/${store._id}/locations`).query({ item: 'roofing nails' }).set(auth(executor.token)).expect(404);

    // Deleting a store is for editors, and takes its locations along.
    await request(app)
      .put(`/api/stores/${store._id}/locations`)
      .set(auth(executor.token))
      .send({ item: 'Tarp', aisle: '3' })
      .expect(200);
    await request(app).delete(`/api/stores/${store._id}`).set(auth(executor.token)).expect(403);
    await request(app).delete(`/api/stores/${store._id}`).set(auth(editor.token)).expect(204);
    await request(app).get(`/api/stores/${store._id}`).set(auth(editor.token)).expect(404);
    const { collection } = await import('../src/data/index.js');
    assert.equal(await collection('storeLocations').countDocuments({ storeId: store._id }), 0);
  });

  it('names a store on first use from a list and scopes stores to the list', async () => {
    const owner = await registerAndVerify('stores-first-owner@example.com');
    const executor = await registerAndVerify('stores-first-exec@example.com');
    const viewer = await registerAndVerify('stores-first-viewer@example.com');
    const projectId = await createProject(owner.token, 'Family');
    await invite(owner.token, executor, projectId, 'executor');
    await invite(owner.token, viewer, projectId, 'viewer');
    const task = await createTask(owner.token, { title: 'Groceries', projectId, kind: 'shopping' });

    const first = await request(app)
      .post(`/api/tasks/${task._id}/shopping/stores`)
      .set(auth(executor.token))
      .send({ name: 'Costco' })
      .expect(201);
    assert.equal(first.body.created, true);
    assert.equal(first.body.store.projectId, projectId);
    const again = await request(app)
      .post(`/api/tasks/${task._id}/shopping/stores`)
      .set(auth(owner.token))
      .send({ name: 'COSTCO' })
      .expect(200);
    assert.equal(again.body.created, false);
    assert.equal(again.body.store._id, first.body.store._id);
    await request(app).post(`/api/tasks/${task._id}/shopping/stores`).set(auth(viewer.token)).send({ name: 'Lidl' }).expect(403);

    const context = await request(app).get(`/api/tasks/${task._id}/shopping/context`).set(auth(viewer.token)).expect(200);
    assert.deepEqual(context.body.stores.map((s: Store) => s.name), ['Costco']);
    assert.equal(context.body.canUseStores, false);
    assert.equal(context.body.canManageStores, false);
    const execContext = await request(app).get(`/api/tasks/${task._id}/shopping/context`).set(auth(executor.token)).expect(200);
    assert.equal(execContext.body.canUseStores, true);
    assert.equal(execContext.body.canManageStores, false);

    // Another list of the executor's (in their own default project) has its own stores.
    const personal = await createTask(executor.token, { title: 'My list', kind: 'shopping' });
    const own = await request(app)
      .post(`/api/tasks/${personal._id}/shopping/stores`)
      .set(auth(executor.token))
      .send({ name: 'Costco' })
      .expect(201);
    assert.notEqual(own.body.store.projectId, projectId);
    assert.notEqual(own.body.store._id, first.body.store._id);
    const personalContext = await request(app)
      .get(`/api/tasks/${personal._id}/shopping/context`)
      .set(auth(executor.token))
      .expect(200);
    assert.deepEqual(personalContext.body.stores.map((s: Store) => s._id), [own.body.store._id]);
    assert.equal(personalContext.body.canManageStores, true);
    await request(app).get(`/api/stores/${own.body.store._id}`).set(auth(owner.token)).expect(404);
  });

  it('learns the walking order from finished trips until someone sorts it by hand', async () => {
    const owner = await registerAndVerify('stores-walk-owner@example.com');
    const executor = await registerAndVerify('stores-walk-exec@example.com');
    const projectId = await createProject(owner.token, 'Walkers');
    await invite(owner.token, executor, projectId, 'executor');
    const task = await createTask(owner.token, { title: 'Groceries', projectId, kind: 'shopping' });

    const trip = async (order: Array<[string, string]>, day: number) => {
      const ids: string[] = [];
      for (const [description, category] of order) {
        ids.push(await addItem(owner.token, task._id, { description, category }));
      }
      for (let i = 0; i < ids.length; i++) {
        await check(executor.token, task._id, ids[i]!, `2026-11-${String(day).padStart(2, '0')}T10:0${i}:00.000Z`);
      }
      const res = await request(app)
        .post(`/api/tasks/${task._id}/shopping/finish-trip`)
        .set(auth(executor.token))
        .send({ store: 'Lidl' })
        .expect(200);
      return res.body.store as Store;
    };

    // First trip creates the store (executor, first use) and learns its order.
    const afterFirst = await trip([['Apples', 'Produce'], ['Bread', 'Bakery'], ['Milk', 'Dairy']], 1);
    assert.equal(afterFirst.name, 'Lidl');
    assert.equal(afterFirst.tripCount, 1);
    assert.deepEqual(afterFirst.categoryOrder, ['Produce', 'Bakery', 'Dairy']);
    // Two more trips where bakery comes after dairy outvote the first.
    await trip([['Pears', 'Produce'], ['Cheese', 'Dairy'], ['Rolls', 'Bakery']], 8);
    const third = await trip([['Kale', 'Produce'], ['Yogurt', 'Dairy'], ['Buns', 'Bakery'], ['Soap', 'Household']], 15);
    assert.equal(third.tripCount, 3);
    assert.deepEqual(third.categoryOrder.slice(0, 3), ['Produce', 'Dairy', 'Bakery']);

    // Sorted by hand (editor), it stays put after the next trip.
    await request(app)
      .patch(`/api/stores/${third._id}`)
      .set(auth(owner.token))
      .send({ categoryOrder: ['Bakery', 'Dairy', 'Produce'] })
      .expect(200);
    const fourth = await trip([['Plums', 'Produce'], ['Butter', 'Dairy']], 22);
    assert.deepEqual(fourth.categoryOrder, ['Bakery', 'Dairy', 'Produce']);
    assert.equal(fourth.tripCount, 4);
    // Back to learning.
    const relearned = await request(app)
      .patch(`/api/stores/${third._id}`)
      .set(auth(owner.token))
      .send({ categoryOrder: null })
      .expect(200);
    assert.equal(relearned.body.store.categoryOrderManual, false);
    assert.equal(relearned.body.store.categoryOrder[0], 'Produce');
  });

  it('deletes a project\'s stores and locations with the project', async () => {
    const owner = await registerAndVerify('stores-cascade@example.com');
    const projectId = await createProject(owner.token, 'Temporary');
    const created = await request(app)
      .post(`/api/projects/${projectId}/stores`)
      .set(auth(owner.token))
      .send({ name: 'Corner shop' })
      .expect(201);
    await request(app)
      .put(`/api/stores/${created.body.store._id}/locations`)
      .set(auth(owner.token))
      .send({ item: 'Milk', aisle: '1' })
      .expect(200);
    await request(app).delete(`/api/projects/${projectId}`).set(auth(owner.token)).expect(200);
    const { collection } = await import('../src/data/index.js');
    assert.equal(await collection('stores').countDocuments({ projectId }), 0);
    assert.equal(await collection('storeLocations').countDocuments({ projectId }), 0);
  });
});
