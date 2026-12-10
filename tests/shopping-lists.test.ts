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

async function createProject(token: string, name: string, parentId?: string) {
  const res = await request(app)
    .post('/api/projects')
    .set(auth(token))
    .send({ name, ...(parentId ? { parentId } : {}) })
    .expect(201);
  return res.body.project._id as string;
}

async function createTask(token: string, body: Record<string, unknown>) {
  const res = await request(app).post('/api/tasks').set(auth(token)).send(body).expect(201);
  return res.body.task as { _id: string; subtasks: Array<{ _id: string }>; steps: Array<{ _id: string; text: string }> };
}

async function addItem(token: string, taskId: string, body: Record<string, unknown>, path: string[] = []) {
  const query = path.length > 0 ? `?path=${path.join(',')}` : '';
  const res = await request(app).post(`/api/tasks/${taskId}/materials${query}`).set(auth(token)).send(body).expect(201);
  return res.body.lineId as string;
}

function patchItem(token: string, taskId: string, lineId: string, body: Record<string, unknown>, path: string[] = []) {
  const query = path.length > 0 ? `?path=${path.join(',')}` : '';
  return request(app).patch(`/api/tasks/${taskId}/materials/${lineId}${query}`).set(auth(token)).send(body);
}

function auth(token: string) {
  return { Authorization: `Bearer ${token}` };
}

type Line = { _id: string; description: string; status?: string; addedBy?: string };
type Source = { taskId: string; path: string[]; lineId: string; status: string; canCheck: boolean; canEdit: boolean; dueDate?: string };
type Row = {
  key: string;
  description: string;
  unit?: string;
  quantity: number;
  neededQuantity: number;
  status: string;
  store?: string;
  category?: string;
  neededBy: string | null;
  estimate: number;
  spent: number;
  sources: Source[];
};

describe('shopping: finish trip', () => {
  it('logs a shopping_trip with totals and check-off order, then keeps only needed lines', async () => {
    const alice = await registerAndVerify('trip-owner@example.com');
    const bob = await registerAndVerify('trip-executor@example.com');
    const projectId = await createProject(alice.token, 'Household');
    await invite(alice.token, bob, projectId, 'executor');
    const task = await createTask(alice.token, { title: 'Groceries', projectId, kind: 'shopping' });

    const milk = await addItem(alice.token, task._id, { description: 'Milk', quantity: 2, unitPrice: 1.5, store: 'Costco' });
    const eggs = await addItem(alice.token, task._id, { description: 'Eggs', quantity: 1, unitPrice: 4, store: 'Costco' });
    const bread = await addItem(alice.token, task._id, { description: 'Bread', quantity: 1, unitPrice: 3 });
    const jam = await addItem(alice.token, task._id, { description: 'Jam', quantity: 1, unitPrice: 5 });
    const tea = await addItem(alice.token, task._id, { description: 'Tea', quantity: 1, unitPrice: 2 });

    // Eggs first (by bob, the executor), then milk at a real price; bread skipped; tea on hand.
    await patchItem(bob.token, task._id, eggs, { status: 'purchased', purchasedAt: '2026-12-01T10:00:00.000Z' }).expect(200);
    await patchItem(alice.token, task._id, milk, {
      status: 'purchased',
      actualUnitPrice: 1.25,
      purchasedAt: '2026-12-01T10:05:00.000Z',
    }).expect(200);
    await patchItem(alice.token, task._id, bread, { status: 'skipped' }).expect(200);
    await patchItem(alice.token, task._id, tea, { status: 'on_hand' }).expect(200);

    // Executors may finish the trip they shopped.
    const res = await request(app)
      .post(`/api/tasks/${task._id}/shopping/finish-trip`)
      .set(auth(bob.token))
      .send({})
      .expect(200);

    const trip = res.body.trip;
    assert.equal(trip.store, 'Costco', 'the one store every bought line names');
    assert.equal(trip.total, 6.5); // 2 × 1.25 + 1 × 4
    assert.equal(trip.estimate, 7); // 2 × 1.5 + 1 × 4
    assert.deepEqual(trip.checkOffOrder, [eggs, milk]);
    assert.deepEqual(trip.skipped.map((s: { lineId: string }) => s.lineId), [bread]);
    assert.deepEqual([...trip.buyers].sort(), [alice.userId, bob.userId].sort());
    assert.equal(trip.finishedBy, bob.userId);

    const remaining = (res.body.task.materials as Line[]).map((line) => line._id).sort();
    assert.deepEqual(remaining, [jam, tea].sort(), 'needed and on-hand lines stay');

    const activity = await request(app).get(`/api/tasks/${task._id}/activity`).set(auth(alice.token)).expect(200);
    const entry = (activity.body.activity as Array<{ action: string; details: Record<string, unknown> }>).find(
      (item) => item.action === 'shopping_trip'
    );
    assert.ok(entry, 'shopping_trip activity written');
    assert.equal(entry.details.total, 6.5);
    assert.equal((entry.details.items as unknown[]).length, 2);
    assert.deepEqual(entry.details.checkOffOrder, [eggs, milk]);

    // Nothing left to finish.
    await request(app).post(`/api/tasks/${task._id}/shopping/finish-trip`).set(auth(alice.token)).send({}).expect(400);
  });

  it('uses a store given at finish time and refuses viewers and outsiders', async () => {
    const alice = await registerAndVerify('trip-store-owner@example.com');
    const carol = await registerAndVerify('trip-viewer@example.com');
    const mallory = await registerAndVerify('trip-outsider@example.com');
    const projectId = await createProject(alice.token, 'Household');
    await invite(alice.token, carol, projectId, 'viewer');
    const task = await createTask(alice.token, { title: 'Groceries', projectId, kind: 'shopping' });
    const a = await addItem(alice.token, task._id, { description: 'Apples', store: 'Aldi' });
    await addItem(alice.token, task._id, { description: 'Pears', store: 'Lidl' });
    await patchItem(alice.token, task._id, a, { status: 'purchased' }).expect(200);

    await request(app).post(`/api/tasks/${task._id}/shopping/finish-trip`).set(auth(carol.token)).send({}).expect(403);
    await request(app).post(`/api/tasks/${task._id}/shopping/finish-trip`).set(auth(mallory.token)).send({}).expect(404);

    const res = await request(app)
      .post(`/api/tasks/${task._id}/shopping/finish-trip`)
      .set(auth(alice.token))
      .send({ store: 'Farmers market' })
      .expect(200);
    assert.equal(res.body.trip.store, 'Farmers market');
    assert.equal(res.body.task.materials.length, 1);
  });

  it('finishes a subtask list with ?path=', async () => {
    const alice = await registerAndVerify('trip-subtask@example.com');
    const projectId = await createProject(alice.token, 'Roof');
    const task = await createTask(alice.token, { title: 'Fix roof', projectId, subtasks: [{ title: 'Flashing' }] });
    const subtaskId = task.subtasks[0]!._id;
    const line = await addItem(alice.token, task._id, { description: 'Flashing tape' }, [subtaskId]);
    await patchItem(alice.token, task._id, line, { status: 'purchased' }, [subtaskId]).expect(200);
    const res = await request(app)
      .post(`/api/tasks/${task._id}/shopping/finish-trip?path=${subtaskId}`)
      .set(auth(alice.token))
      .send({})
      .expect(200);
    assert.equal(res.body.task.subtasks[0].materials.length, 0);
    assert.equal(res.body.trip.items[0].description, 'Flashing tape');
  });
});

describe('shopping: items record who added them', () => {
  it('stamps addedBy on per-item adds and keeps it through whole-list saves', async () => {
    const alice = await registerAndVerify('added-by@example.com');
    const projectId = await createProject(alice.token, 'Household');
    const task = await createTask(alice.token, { title: 'Groceries', projectId, kind: 'shopping' });
    const lineId = await addItem(alice.token, task._id, { description: 'Milk' });

    const saved = await request(app)
      .patch(`/api/tasks/${task._id}`)
      .set(auth(alice.token))
      .send({ materials: [{ _id: lineId, description: 'Milk', quantity: 2, unitPrice: 1 }] })
      .expect(200);
    assert.equal((saved.body.task.materials as Line[])[0]!.addedBy, alice.userId);
  });
});

describe('shopping: convert steps', () => {
  it('turns steps into items (done steps purchased) and makes the task a shopping list', async () => {
    const alice = await registerAndVerify('convert-owner@example.com');
    const bob = await registerAndVerify('convert-executor@example.com');
    const projectId = await createProject(alice.token, 'Household');
    await invite(alice.token, bob, projectId, 'executor');
    const task = await createTask(alice.token, {
      title: 'Groceries',
      projectId,
      steps: [{ text: '2 kg apples' }, { text: 'milk', done: true }, { text: 'call mum' }],
    });
    const [apples, milk, call] = task.steps;

    const items = [
      { stepId: apples!._id, description: 'apples', quantity: 2, unit: 'kg' },
      { stepId: milk!._id, description: 'milk', quantity: 1 },
    ];
    await request(app)
      .post(`/api/tasks/${task._id}/shopping/convert-steps`)
      .set(auth(bob.token))
      .send({ items, kind: 'shopping' })
      .expect(403);

    const res = await request(app)
      .post(`/api/tasks/${task._id}/shopping/convert-steps`)
      .set(auth(alice.token))
      .send({ items: [...items, { stepId: '000000000000000000000000', description: 'ghost' }], kind: 'shopping' })
      .expect(200);
    assert.equal(res.body.converted, 2);
    assert.equal(res.body.task.kind, 'shopping');
    assert.deepEqual(res.body.task.steps.map((s: { _id: string }) => s._id), [call!._id]);
    const lines = res.body.task.materials as Array<Line & { quantity: number; unit?: string }>;
    assert.deepEqual(
      lines.map((line) => [line.description, line.quantity, line.unit ?? null, line.status ?? 'needed']),
      [
        ['apples', 2, 'kg', 'needed'],
        ['milk', 1, null, 'purchased'],
      ]
    );
    assert.equal(res.body.task.percentComplete, 50);
  });
});

describe('shopping: project shopping list', () => {
  it('aggregates the subtree, merges duplicates, and reports needed-by and sources', async () => {
    const alice = await registerAndVerify('project-shop-owner@example.com');
    const carol = await registerAndVerify('project-shop-viewer@example.com');
    const mallory = await registerAndVerify('project-shop-outsider@example.com');
    const roof = await createProject(alice.token, 'Fix the roof');
    const chimney = await createProject(alice.token, 'Chimney', roof);
    const unrelated = await createProject(alice.token, 'Garden');
    await invite(alice.token, carol, roof, 'viewer');

    const shingles = await createTask(alice.token, {
      title: 'Replace shingles',
      projectId: roof,
      dueDate: '2027-03-10T00:00:00.000Z',
      subtasks: [{ title: 'Ridge cap', dueDate: '2027-03-01T00:00:00.000Z' }],
    });
    const flashing = await createTask(alice.token, {
      title: 'Redo chimney flashing',
      projectId: chimney,
      dueDate: '2027-02-15T00:00:00.000Z',
    });
    const garden = await createTask(alice.token, { title: 'Plant beds', projectId: unrelated });

    await addItem(alice.token, shingles._id, { description: 'Architectural shingles', quantity: 30, unit: 'bundle', unitPrice: 40 });
    const nailsA = await addItem(alice.token, shingles._id, { description: 'Roofing nails', quantity: 2, unit: 'box', unitPrice: 30 });
    const ridgeNails = await addItem(
      alice.token,
      shingles._id,
      { description: 'roofing  NAILS', quantity: 1, unit: 'box', unitPrice: 30 },
      [shingles.subtasks[0]!._id]
    );
    const nailsB = await addItem(alice.token, flashing._id, { description: 'Roofing nails', quantity: 1, unit: 'box', unitPrice: 30 });
    const tape = await addItem(alice.token, flashing._id, { description: 'Flashing tape', quantity: 1, unitPrice: 12 });
    await patchItem(alice.token, flashing._id, tape, { status: 'purchased', actualUnitPrice: 15 }).expect(200);
    await addItem(alice.token, garden._id, { description: 'Compost' });

    const res = await request(app).get(`/api/projects/${roof}/shopping`).set(auth(alice.token)).expect(200);
    const rows = res.body.rows as Row[];
    assert.deepEqual(
      rows.map((row) => row.description),
      ['Roofing nails', 'Architectural shingles', 'Flashing tape'],
      'needed first by earliest needed-by; bought last; other projects excluded'
    );

    const nails = rows[0]!;
    assert.equal(nails.quantity, 4);
    assert.equal(nails.neededQuantity, 4);
    assert.equal(nails.unit, 'box');
    assert.equal(nails.estimate, 120);
    assert.equal(nails.neededBy, '2027-02-15T00:00:00.000Z', 'earliest due date of the tasks using it');
    assert.deepEqual(
      nails.sources.map((source) => [source.taskId, source.path, source.lineId]).sort(),
      [
        [shingles._id, [], nailsA],
        [shingles._id, [shingles.subtasks[0]!._id], ridgeNails],
        [flashing._id, [], nailsB],
      ].sort()
    );
    const ridge = nails.sources.find((source) => source.lineId === ridgeNails)!;
    assert.equal(ridge.dueDate, '2027-03-01T00:00:00.000Z', 'a subtask uses its own due date');
    assert.ok(nails.sources.every((source) => source.canCheck && source.canEdit));

    const bought = rows[2]!;
    assert.equal(bought.status, 'purchased');
    assert.equal(bought.spent, 15);
    assert.equal(res.body.totals.estimate, 30 * 40 + 120);
    assert.equal(res.body.totals.spent, 15);

    // The child project alone sees only its own lines.
    const child = await request(app).get(`/api/projects/${chimney}/shopping`).set(auth(alice.token)).expect(200);
    assert.deepEqual((child.body.rows as Row[]).map((row) => row.description), ['Roofing nails', 'Flashing tape']);

    // Viewers read the list but cannot check anything.
    const viewer = await request(app).get(`/api/projects/${roof}/shopping`).set(auth(carol.token)).expect(200);
    assert.equal((viewer.body.rows as Row[]).length, 3);
    assert.ok((viewer.body.rows as Row[]).every((row) => row.sources.every((source) => !source.canCheck && !source.canEdit)));

    await request(app).get(`/api/projects/${roof}/shopping`).set(auth(mallory.token)).expect(404);
  });

  it('checking a merged row means patching each source line', async () => {
    const alice = await registerAndVerify('project-shop-check@example.com');
    const roof = await createProject(alice.token, 'Roof');
    const t1 = await createTask(alice.token, { title: 'A', projectId: roof });
    const t2 = await createTask(alice.token, { title: 'B', projectId: roof });
    await addItem(alice.token, t1._id, { description: 'Tarp', quantity: 1 });
    await addItem(alice.token, t2._id, { description: 'tarp', quantity: 2 });

    const before = await request(app).get(`/api/projects/${roof}/shopping`).set(auth(alice.token)).expect(200);
    const row = (before.body.rows as Row[])[0]!;
    assert.equal(row.sources.length, 2);
    for (const source of row.sources) {
      await patchItem(alice.token, source.taskId, source.lineId, { status: 'purchased' }, source.path).expect(200);
    }
    const afterRes = await request(app).get(`/api/projects/${roof}/shopping`).set(auth(alice.token)).expect(200);
    const merged = (afterRes.body.rows as Row[])[0]!;
    assert.equal(merged.status, 'purchased');
    assert.equal(merged.neededQuantity, 0);
  });
});

describe('shopping: global shopping page', () => {
  it('lists needed lines across accessible projects, by store, with a store filter', async () => {
    const alice = await registerAndVerify('global-shop@example.com');
    const bob = await registerAndVerify('global-shop-other@example.com');
    const household = await createProject(alice.token, 'Household');
    const roof = await createProject(alice.token, 'Roof');
    const bobsProject = await createProject(bob.token, 'Bob only');

    const groceries = await createTask(alice.token, { title: 'Groceries', projectId: household, kind: 'shopping' });
    const roofTask = await createTask(alice.token, { title: 'Fix roof', projectId: roof });
    const bobTask = await createTask(bob.token, { title: 'Bob list', projectId: bobsProject });

    await addItem(alice.token, groceries._id, { description: 'Milk', store: 'Costco', category: 'Dairy' });
    await addItem(alice.token, groceries._id, { description: 'Bananas', store: 'Costco', category: 'Produce' });
    // A shopping list's items get the keyword category when none is given (Phase 4 walking order).
    await addItem(alice.token, groceries._id, { description: 'Bread' });
    const done = await addItem(alice.token, groceries._id, { description: 'Butter', store: 'Costco' });
    await patchItem(alice.token, groceries._id, done, { status: 'purchased' }).expect(200);
    await addItem(alice.token, roofTask._id, { description: 'Tarp', store: 'costco' });
    await addItem(alice.token, roofTask._id, { description: 'Shingles', store: 'Home Depot', category: 'Roofing' });
    await addItem(bob.token, bobTask._id, { description: 'Secret thing', store: 'Costco' });

    const all = await request(app).get('/api/shopping').set(auth(alice.token)).expect(200);
    const rows = all.body.rows as Row[];
    assert.deepEqual(
      rows.map((row) => `${row.store ?? '-'}/${row.category ?? '-'}/${row.description}`),
      ['Costco/Dairy/Milk', 'Costco/Produce/Bananas', 'costco/-/Tarp', 'Home Depot/Roofing/Shingles', '-/Bakery/Bread']
    );
    assert.deepEqual(all.body.stores, ['Costco', 'Home Depot']);
    assert.ok(!rows.some((row) => row.description === 'Secret thing'), 'only accessible tasks');
    assert.ok(!rows.some((row) => row.description === 'Butter'), 'only needed lines');

    const costco = await request(app).get('/api/shopping?store=COSTCO').set(auth(alice.token)).expect(200);
    assert.deepEqual(
      (costco.body.rows as Row[]).map((row) => row.description),
      ['Milk', 'Bananas', 'Tarp', 'Bread'],
      'that store plus lines with no store'
    );
    assert.equal(costco.body.store, 'COSTCO');
  });
});
