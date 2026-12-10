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

type Line = {
  _id: string;
  description: string;
  quantity: number;
  unit?: string;
  unitPrice: number;
  category?: string;
  store?: string;
  status?: string;
};

async function addItem(token: string, taskId: string, body: Record<string, unknown>) {
  const res = await request(app).post(`/api/tasks/${taskId}/materials`).set(auth(token)).send(body).expect(201);
  const line = (res.body.task.materials as Line[]).find((l) => l._id === res.body.lineId)!;
  return { lineId: res.body.lineId as string, line, prefilled: res.body.prefilled as string[] };
}

async function notificationsOf(token: string) {
  const res = await request(app).get('/api/notifications').set(auth(token)).expect(200);
  return (res.body.notifications ?? res.body) as Array<{
    _id: string;
    type: string;
    read: boolean;
    payload: { taskId?: string; itemCount?: number; items?: string[]; message?: string; actorUserId?: string };
  }>;
}

describe('groceries: item memory', () => {
  it('prefills price, store, category and unit from what the same user did last time', async () => {
    const alice = await registerAndVerify('memory-alice@example.com');
    const bob = await registerAndVerify('memory-bob@example.com');
    const projectId = await createProject(alice.token, 'Memory house');
    await invite(alice.token, bob, projectId, 'editor');
    const task = await createTask(alice.token, { title: 'Groceries', projectId, kind: 'shopping' });

    const first = await addItem(alice.token, task._id, { description: 'Oat milk', quantity: 2, unit: 'l', unitPrice: 1.9, store: 'Lidl', category: 'Dairy' });
    assert.deepEqual(first.prefilled, []);
    // Bought at a different price: the price paid is what is remembered.
    await request(app)
      .patch(`/api/tasks/${task._id}/materials/${first.lineId}`)
      .set(auth(alice.token))
      .send({ status: 'purchased', actualUnitPrice: 2.1 })
      .expect(200);
    await request(app).post(`/api/tasks/${task._id}/shopping/finish-trip`).set(auth(alice.token)).send({}).expect(200);

    const again = await addItem(alice.token, task._id, { description: '  OAT   milk ', quantity: 1 });
    assert.equal(again.line.unit, 'l');
    assert.equal(again.line.unitPrice, 2.1);
    assert.equal(again.line.store, 'Lidl');
    assert.equal(again.line.category, 'Dairy');
    assert.deepEqual([...again.prefilled].sort(), ['category', 'store', 'unit', 'unitPrice']);

    // What the caller sends wins; null means "none".
    const explicit = await addItem(alice.token, task._id, { description: 'Oat milk', unitPrice: 3, store: null });
    assert.equal(explicit.line.unitPrice, 3);
    assert.equal(explicit.line.store, undefined);

    // Memory is per user: Bob gets only the keyword category.
    const bobs = await addItem(bob.token, task._id, { description: 'Oat milk', quantity: 1 });
    assert.equal(bobs.line.unitPrice, 0);
    assert.equal(bobs.line.store, undefined);
    assert.deepEqual(bobs.prefilled, []);
  });
});

describe('groceries: staples', () => {
  it('saves usual items (editor) and re-adds all or some, skipping ones already needed', async () => {
    const owner = await registerAndVerify('staples-owner@example.com');
    const executor = await registerAndVerify('staples-exec@example.com');
    const projectId = await createProject(owner.token, 'Staples house');
    await invite(owner.token, executor, projectId, 'executor');
    const task = await createTask(owner.token, { title: 'Groceries', projectId, kind: 'shopping' });

    await request(app)
      .put(`/api/tasks/${task._id}/shopping/staples`)
      .set(auth(executor.token))
      .send({ staples: [{ description: 'Milk' }] })
      .expect(403);
    const saved = await request(app)
      .put(`/api/tasks/${task._id}/shopping/staples`)
      .set(auth(owner.token))
      .send({
        staples: [
          { description: 'Milk', quantity: 2, unit: 'l' },
          { description: 'Bread' },
          { description: ' milk ' },
          { description: 'Eggs', quantity: 12, category: 'Dairy' },
        ],
      })
      .expect(200);
    const staples = saved.body.staples as Array<{ _id: string; description: string; quantity: number }>;
    assert.deepEqual(staples.map((s) => s.description), ['Milk', 'Bread', 'Eggs']);
    const read = await request(app).get(`/api/tasks/${task._id}/shopping/staples`).set(auth(executor.token)).expect(200);
    assert.equal(read.body.canEdit, false);
    assert.equal(read.body.staples.length, 3);
    // Not part of the task payload.
    const fetched = await request(app).get(`/api/tasks/${task._id}`).set(auth(owner.token)).expect(200);
    assert.equal(fetched.body.task.staples, undefined);

    await addItem(owner.token, task._id, { description: 'bread' });
    await request(app).post(`/api/tasks/${task._id}/shopping/staples/add`).set(auth(executor.token)).send({}).expect(403);
    const added = await request(app).post(`/api/tasks/${task._id}/shopping/staples/add`).set(auth(owner.token)).send({}).expect(200);
    assert.equal(added.body.added.length, 2);
    assert.deepEqual(added.body.skipped, [staples[1]!._id]);
    const lines = added.body.task.materials as Line[];
    assert.deepEqual(lines.map((l) => l.description).sort(), ['Eggs', 'Milk', 'bread']);
    const milk = lines.find((l) => l.description === 'Milk')!;
    assert.equal(milk.quantity, 2);
    assert.equal(milk.unit, 'l');

    // Again: everything is on the list already.
    const none = await request(app).post(`/api/tasks/${task._id}/shopping/staples/add`).set(auth(owner.token)).send({ ids: [staples[2]!._id] }).expect(200);
    assert.deepEqual(none.body.added, []);
    assert.deepEqual(none.body.skipped, [staples[2]!._id]);
  });
});

describe('groceries: suggestions from trip history', () => {
  it('suggests items bought at a regular cadence that are due, with dismiss', async () => {
    const owner = await registerAndVerify('cadence-owner@example.com');
    const task = await createTask(owner.token, { title: 'Weekly shop', kind: 'shopping' });
    const { collection } = await import('../src/data/index.js');
    const DAY = 24 * 60 * 60 * 1000;
    const now = Date.now();
    // Milk every 7 days, last 9 days ago; bread every 7 days, last 2 days ago (not due).
    for (const daysAgo of [30, 23, 16, 9]) {
      const at = new Date(now - daysAgo * DAY).toISOString();
      const items = [{ lineId: `m${daysAgo}`, description: 'Milk', quantity: 2, unit: 'l', unitPrice: 1, lineTotal: 2, purchasedAt: at }];
      await collection('activities').create({
        taskId: task._id,
        userId: owner.userId,
        action: 'shopping_trip',
        source: 'user',
        details: { store: null, total: 2, estimate: 2, items, skipped: [], checkOffOrder: [], buyers: [owner.userId], finishedBy: owner.userId, finishedAt: at },
      });
    }
    for (const daysAgo of [16, 9, 2]) {
      const at = new Date(now - daysAgo * DAY).toISOString();
      await collection('activities').create({
        taskId: task._id,
        userId: owner.userId,
        action: 'shopping_trip',
        source: 'user',
        details: { store: null, total: 1, estimate: 1, items: [{ lineId: `b${daysAgo}`, description: 'Bread', quantity: 1, unitPrice: 1, lineTotal: 1, purchasedAt: at }], skipped: [], checkOffOrder: [], buyers: [], finishedBy: owner.userId, finishedAt: at },
      });
    }

    const context = await request(app).get(`/api/tasks/${task._id}/shopping/context`).set(auth(owner.token)).expect(200);
    const suggestions = context.body.suggestions as Array<{ description: string; intervalDays: number; daysSinceLast: number; unit?: string; quantity: number; message: string }>;
    assert.deepEqual(suggestions.map((s) => s.description), ['Milk']);
    assert.equal(suggestions[0]!.intervalDays, 7);
    assert.equal(suggestions[0]!.daysSinceLast, 9);
    assert.equal(suggestions[0]!.unit, 'l');
    assert.equal(suggestions[0]!.quantity, 2);
    assert.match(suggestions[0]!.message, /every ~7 days, last bought 9 days ago/);

    // On the list already → not suggested.
    const { lineId } = await addItem(owner.token, task._id, { description: 'milk' });
    let again = await request(app).get(`/api/tasks/${task._id}/shopping/context`).set(auth(owner.token)).expect(200);
    assert.equal(again.body.suggestions.length, 0);
    await request(app).delete(`/api/tasks/${task._id}/materials/${lineId}`).set(auth(owner.token)).expect(200);

    // Dismissed → hidden.
    await request(app).post(`/api/tasks/${task._id}/shopping/suggestions/dismiss`).set(auth(owner.token)).send({ item: 'Milk' }).expect(204);
    again = await request(app).get(`/api/tasks/${task._id}/shopping/context`).set(auth(owner.token)).expect(200);
    assert.equal(again.body.suggestions.length, 0);
  });
});

describe('groceries: notifications on shared lists', () => {
  it('batches a burst of adds into one notification per member and never notifies the actor', async () => {
    const alex = await registerAndVerify('notify-alex@example.com');
    const sam = await registerAndVerify('notify-sam@example.com');
    const kim = await registerAndVerify('notify-kim@example.com');
    const projectId = await createProject(alex.token, 'Notify house');
    await invite(alex.token, sam, projectId, 'editor');
    await invite(alex.token, kim, projectId, 'viewer');
    const groceries = await createTask(alex.token, { title: 'Groceries', projectId, kind: 'shopping' });
    const roof = await createTask(alex.token, { title: 'Roof', projectId });

    for (const description of ['Milk', 'Eggs', 'Bread']) {
      await addItem(sam.token, groceries._id, { description });
    }
    // A standard task's materials do not notify.
    await addItem(sam.token, roof._id, { description: 'Nails' });

    const forAlex = (await notificationsOf(alex.token)).filter((n) => n.type === 'shopping_items_added');
    assert.equal(forAlex.length, 1);
    assert.equal(forAlex[0]!.payload.itemCount, 3);
    assert.deepEqual(forAlex[0]!.payload.items, ['Milk', 'Eggs', 'Bread']);
    assert.equal(forAlex[0]!.payload.taskId, groceries._id);
    assert.equal(forAlex[0]!.payload.message, 'notify-sam@example.com added 3 items to Groceries');
    const forKim = (await notificationsOf(kim.token)).filter((n) => n.type === 'shopping_items_added');
    assert.equal(forKim.length, 1);
    assert.equal((await notificationsOf(sam.token)).filter((n) => n.type === 'shopping_items_added').length, 0);

    // Once read, the next add starts a new notification.
    await request(app).patch(`/api/notifications/${forAlex[0]!._id}/read`).set(auth(alex.token));
    await addItem(sam.token, groceries._id, { description: 'Butter' });
    const later = (await notificationsOf(alex.token)).filter((n) => n.type === 'shopping_items_added');
    assert.equal(later.length, 2);
    assert.equal(later.find((n) => !n.read)!.payload.itemCount, 1);

    // Staples re-added in one go are one notification too.
    await request(app)
      .put(`/api/tasks/${groceries._id}/shopping/staples`)
      .set(auth(alex.token))
      .send({ staples: [{ description: 'Coffee' }, { description: 'Tea' }] })
      .expect(200);
    await request(app).post(`/api/tasks/${groceries._id}/shopping/staples/add`).set(auth(alex.token)).send({}).expect(200);
    const forSam = (await notificationsOf(sam.token)).filter((n) => n.type === 'shopping_items_added');
    assert.equal(forSam.length, 1);
    assert.equal(forSam[0]!.payload.itemCount, 2);
  });
});

describe('agent: where_is and store locations in get_shopping_list', () => {
  it('answers where an item is and lists items with their spot in walking order', async () => {
    const owner = await registerAndVerify('whereis-owner@example.com');
    const outsider = await registerAndVerify('whereis-outsider@example.com');
    const projectId = await createProject(owner.token, 'Roof job');
    const task = await createTask(owner.token, { title: 'Hardware run', projectId, kind: 'shopping' });
    const store = (
      await request(app).post(`/api/projects/${projectId}/stores`).set(auth(owner.token)).send({ name: 'Home Depot', categoryOrder: ['Lumber', 'Roofing'] }).expect(201)
    ).body.store as { _id: string };
    await request(app).put(`/api/stores/${store._id}/locations`).set(auth(owner.token)).send({ item: 'Roofing nails 1-1/4', aisle: '24', section: 'Roofing', bay: 'B4' }).expect(200);
    await request(app).put(`/api/stores/${store._id}/locations`).set(auth(owner.token)).send({ item: '2x4 studs', aisle: '3', section: 'Lumber' }).expect(200);
    await addItem(owner.token, task._id, { description: 'Roofing nails 1-1/4', store: 'Home Depot', category: 'Roofing' });
    await addItem(owner.token, task._id, { description: '2x4 studs', store: 'Home Depot', category: 'Lumber' });
    await addItem(owner.token, task._id, { description: 'Caulk', store: 'Home Depot', category: 'Paint' });

    const { executeTool } = await import('../src/agent/tools.js');
    const where = await executeTool('where_is', { item: 'nails', store: 'home depot' }, owner.userId, { source: 'agent' });
    assert.equal(where.success, true, where.text);
    const found = JSON.parse(where.text).found as Array<{ store: string; location: string }>;
    assert.equal(found.length, 1);
    assert.equal(found[0]!.store, 'Home Depot');
    assert.equal(found[0]!.location, 'Aisle 24 · Roofing · bay B4');

    const nowhere = JSON.parse((await executeTool('where_is', { item: 'tarp' }, owner.userId, { source: 'agent' })).text);
    assert.equal(nowhere.found.length, 0);
    assert.match(nowhere.message, /Nobody has recorded/);
    // Other people's stores are invisible.
    const hidden = JSON.parse((await executeTool('where_is', { item: 'nails' }, outsider.userId, { source: 'agent' })).text);
    assert.equal(hidden.found.length, 0);
    // Small-model argument aliases.
    const aliased = await executeTool('where_is', { name: 'roofing nails 1-1/4', storeName: 'Home Depot' }, owner.userId, { source: 'agent' });
    assert.equal(JSON.parse(aliased.text).found.length, 1);

    const list = await executeTool('get_shopping_list', { id: task._id, store: 'Home Depot' }, owner.userId, { source: 'agent' });
    assert.equal(list.success, true, list.text);
    const items = JSON.parse(list.text).lists[0].items as Array<{ description: string; location?: string }>;
    assert.deepEqual(items.map((i) => i.description), ['2x4 studs', 'Roofing nails 1-1/4', 'Caulk']);
    assert.equal(items[0]!.location, 'Aisle 3 · Lumber');
    assert.equal(items[2]!.location, undefined);
  });
});
