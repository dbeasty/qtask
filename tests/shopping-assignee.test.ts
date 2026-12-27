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

type User = { token: string; userId: string; email: string };

async function registerAndVerify(email: string, password = 'password1234'): Promise<User> {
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

async function invite(owner: User, invitee: User, projectId: string, role: 'editor' | 'executor' | 'viewer') {
  const res = await request(app)
    .post(`/api/projects/${projectId}/collaborators`)
    .set(auth(owner.token))
    .send({ email: invitee.email, role })
    .expect(201);
  await request(app).post(`/api/invites/${res.body.invite._id}/accept`).set(auth(invitee.token)).expect(200);
}

async function createProject(token: string, name: string) {
  const res = await request(app).post('/api/projects').set(auth(token)).send({ name }).expect(201);
  return res.body.project._id as string;
}

async function createList(token: string, projectId: string, title = 'Groceries') {
  const res = await request(app)
    .post('/api/tasks')
    .set(auth(token))
    .send({ title, projectId, kind: 'shopping' })
    .expect(201);
  return res.body.task._id as string;
}

function addItem(token: string, taskId: string, body: Record<string, unknown>) {
  return request(app).post(`/api/tasks/${taskId}/materials`).set(auth(token)).send(body);
}

function patchItem(token: string, taskId: string, lineId: string, body: Record<string, unknown>, path: string[] = []) {
  const query = path.length > 0 ? `?path=${path.join(',')}` : '';
  return request(app).patch(`/api/tasks/${taskId}/materials/${lineId}${query}`).set(auth(token)).send(body);
}

type Line = { _id: string; description: string; status?: string; assigneeId?: string; purchasedBy?: string };

async function lineOf(token: string, taskId: string, lineId: string): Promise<Line> {
  const res = await request(app).get(`/api/tasks/${taskId}`).set(auth(token)).expect(200);
  return (res.body.task.materials as Line[]).find((line) => line._id === lineId)!;
}

/** A household: Alice owns it, Bob is an editor, Cara an executor, Vic a viewer; Olga is outside. */
async function household(prefix: string) {
  const alice = await registerAndVerify(`${prefix}-alice@example.com`);
  const bob = await registerAndVerify(`${prefix}-bob@example.com`);
  const cara = await registerAndVerify(`${prefix}-cara@example.com`);
  const vic = await registerAndVerify(`${prefix}-vic@example.com`);
  const olga = await registerAndVerify(`${prefix}-olga@example.com`);
  const projectId = await createProject(alice.token, 'Home');
  await invite(alice, bob, projectId, 'editor');
  await invite(alice, cara, projectId, 'executor');
  await invite(alice, vic, projectId, 'viewer');
  return { alice, bob, cara, vic, olga, projectId };
}

describe('shopping: who is getting it', () => {
  it('sets, changes and clears an assignee through the per-item endpoints', async () => {
    const { alice, bob, cara, projectId } = await household('assign-basic');
    const taskId = await createList(alice.token, projectId);

    const added = await addItem(alice.token, taskId, { description: 'Milk', assigneeId: cara.userId }).expect(201);
    const lineId = added.body.lineId as string;
    assert.equal((await lineOf(alice.token, taskId, lineId)).assigneeId, cara.userId);

    const changed = await patchItem(alice.token, taskId, lineId, { assigneeId: bob.userId }).expect(200);
    assert.equal((changed.body.task.materials as Line[])[0]!.assigneeId, bob.userId);

    const cleared = await patchItem(alice.token, taskId, lineId, { assigneeId: null }).expect(200);
    assert.equal((cleared.body.task.materials as Line[])[0]!.assigneeId, undefined);

    // An unassigned item looks exactly as before: no field at all.
    const plain = await addItem(alice.token, taskId, { description: 'Eggs' }).expect(201);
    assert.ok(!('assigneeId' in (await lineOf(alice.token, taskId, plain.body.lineId))));
  });

  it('only assigns people who can see the list', async () => {
    const { alice, vic, olga, projectId } = await household('assign-who');
    const taskId = await createList(alice.token, projectId);
    await addItem(alice.token, taskId, { description: 'Bread', assigneeId: olga.userId }).expect(400);
    const lineId = (await addItem(alice.token, taskId, { description: 'Bread' }).expect(201)).body.lineId as string;
    await patchItem(alice.token, taskId, lineId, { assigneeId: olga.userId }).expect(400);
    await patchItem(alice.token, taskId, lineId, { assigneeId: 'not-a-user' }).expect(400);
    // A viewer can see the list, so they can be asked to pick something up.
    await patchItem(alice.token, taskId, lineId, { assigneeId: vic.userId }).expect(200);
    // Outsiders learn nothing about the list, whoever they name.
    await patchItem(olga.token, taskId, lineId, { assigneeId: olga.userId }).expect(404);
  });

  it('lets an executor claim and release items for themselves but not assign others', async () => {
    const { alice, bob, cara, projectId } = await household('assign-roles');
    const taskId = await createList(alice.token, projectId);
    const milk = (await addItem(alice.token, taskId, { description: 'Milk' }).expect(201)).body.lineId as string;
    const eggs = (await addItem(alice.token, taskId, { description: 'Eggs', assigneeId: bob.userId }).expect(201)).body
      .lineId as string;

    // "I'll get it" on an unclaimed item, then "not getting it".
    await patchItem(cara.token, taskId, milk, { assigneeId: cara.userId }).expect(200);
    assert.equal((await lineOf(alice.token, taskId, milk)).assigneeId, cara.userId);
    await patchItem(cara.token, taskId, milk, { assigneeId: null }).expect(200);
    assert.equal((await lineOf(alice.token, taskId, milk)).assigneeId, undefined);

    // Handing work to someone else, or taking it from them, is an editor's call.
    await patchItem(cara.token, taskId, milk, { assigneeId: alice.userId }).expect(403);
    await patchItem(cara.token, taskId, eggs, { assigneeId: cara.userId }).expect(403);
    await patchItem(cara.token, taskId, eggs, { assigneeId: null }).expect(403);
    assert.equal((await lineOf(alice.token, taskId, eggs)).assigneeId, bob.userId);

    // Claiming together with checking off is still executor work.
    await patchItem(cara.token, taskId, milk, { assigneeId: cara.userId, status: 'purchased' }).expect(200);
    const bought = await lineOf(alice.token, taskId, milk);
    assert.equal(bought.assigneeId, cara.userId);
    assert.equal(bought.purchasedBy, cara.userId);

    // An editor may reassign anything.
    await patchItem(bob.token, taskId, eggs, { assigneeId: cara.userId }).expect(200);
    await patchItem(bob.token, taskId, eggs, { assigneeId: null }).expect(200);
  });

  it('refuses viewers, even for themselves', async () => {
    const { alice, vic, projectId } = await household('assign-viewer');
    const taskId = await createList(alice.token, projectId);
    const lineId = (await addItem(alice.token, taskId, { description: 'Tea' }).expect(201)).body.lineId as string;
    await patchItem(vic.token, taskId, lineId, { assigneeId: vic.userId }).expect(403);
  });

  it('keeps the assignee through whole-list saves that leave it out, and clears it with null', async () => {
    const { alice, bob, projectId } = await household('assign-whole');
    const taskId = await createList(alice.token, projectId);
    const lineId = (await addItem(alice.token, taskId, { description: 'Rice', assigneeId: bob.userId }).expect(201)).body
      .lineId as string;

    await request(app)
      .patch(`/api/tasks/${taskId}`)
      .set(auth(alice.token))
      .send({ materials: [{ _id: lineId, description: 'Rice', quantity: 2, unitPrice: 0 }] })
      .expect(200);
    assert.equal((await lineOf(alice.token, taskId, lineId)).assigneeId, bob.userId);

    await request(app)
      .patch(`/api/tasks/${taskId}`)
      .set(auth(alice.token))
      .send({ materials: [{ _id: lineId, description: 'Rice', quantity: 2, unitPrice: 0, assigneeId: null }] })
      .expect(200);
    assert.equal((await lineOf(alice.token, taskId, lineId)).assigneeId, undefined);
  });
});

describe('shopping: whole-task writes only assign people who can see the list', () => {
  type Tree = { _id: string; materials?: Line[]; subtasks?: Tree[] };

  it('checks list saves, task and subtask creation, but not assignees a line already had', async () => {
    const { alice, bob, olga, projectId } = await household('assign-tree');
    const taskId = await createList(alice.token, projectId);
    const lineId = (await addItem(alice.token, taskId, { description: 'Rice', assigneeId: bob.userId }).expect(201)).body
      .lineId as string;
    const save = (materials: unknown[]) =>
      request(app).patch(`/api/tasks/${taskId}`).set(auth(alice.token)).send({ materials });

    // A whole-list save naming an outsider is refused, for a new line or an existing one.
    await save([{ _id: lineId, description: 'Rice', quantity: 1, unitPrice: 0, assigneeId: olga.userId }]).expect(400);
    await save([
      { _id: lineId, description: 'Rice', quantity: 1, unitPrice: 0 },
      { description: 'Beans', quantity: 1, unitPrice: 0, assigneeId: olga.userId },
    ]).expect(400);
    assert.equal((await lineOf(alice.token, taskId, lineId)).assigneeId, bob.userId);

    // Creating a task or a subtask with items is checked too.
    await request(app)
      .post('/api/tasks')
      .set(auth(alice.token))
      .send({ title: 'Party', projectId, materials: [{ description: 'Ice', quantity: 1, unitPrice: 0, assigneeId: olga.userId }] })
      .expect(400);
    const party = await request(app)
      .post('/api/tasks')
      .set(auth(alice.token))
      .send({ title: 'Party', projectId, materials: [{ description: 'Ice', quantity: 1, unitPrice: 0, assigneeId: bob.userId }] })
      .expect(201);
    assert.equal((party.body.task.materials as Line[])[0]!.assigneeId, bob.userId);
    await request(app)
      .post(`/api/tasks/${taskId}/subtasks`)
      .set(auth(alice.token))
      .send({ title: 'BBQ', materials: [{ description: 'Coal', quantity: 1, unitPrice: 0, assigneeId: olga.userId }] })
      .expect(400);
    const withSub = await request(app)
      .post(`/api/tasks/${taskId}/subtasks`)
      .set(auth(alice.token))
      .send({ title: 'BBQ', materials: [{ description: 'Coal', quantity: 1, unitPrice: 0 }] })
      .expect(201);
    const sub = (withSub.body.task.subtasks as Tree[]).find((candidate) => candidate.materials?.[0]?.description === 'Coal')!;
    await request(app)
      .patch(`/api/tasks/${taskId}/subtasks?path=${sub._id}`)
      .set(auth(alice.token))
      .send({ materials: [{ _id: sub.materials![0]!._id, description: 'Coal', quantity: 1, unitPrice: 0, assigneeId: olga.userId }] })
      .expect(400);

    // Bob leaves; the list still saves with his old claim on it.
    await request(app).delete(`/api/projects/${projectId}/collaborators/${bob.userId}`).set(auth(alice.token)).expect(200);
    await save([{ _id: lineId, description: 'Rice', quantity: 3, unitPrice: 0 }]).expect(200);
    await save([{ _id: lineId, description: 'Rice', quantity: 3, unitPrice: 0, assigneeId: bob.userId }]).expect(200);
    // ...but he cannot be given anything new.
    await addItem(alice.token, taskId, { description: 'Tea', assigneeId: bob.userId }).expect(400);
  });

  it('drops assignees who cannot see the project a list is copied into', async () => {
    const { alice, bob, projectId } = await household('assign-dup');
    const taskId = await createList(alice.token, projectId);
    await addItem(alice.token, taskId, { description: 'Milk', assigneeId: bob.userId }).expect(201);
    await addItem(alice.token, taskId, { description: 'Eggs', assigneeId: alice.userId }).expect(201);
    const elsewhere = await createProject(alice.token, 'Cabin');
    const copy = await request(app)
      .post(`/api/tasks/${taskId}/duplicate`)
      .set(auth(alice.token))
      .send({ projectId: elsewhere })
      .expect(201);
    const byName = Object.fromEntries((copy.body.task.materials as Line[]).map((line) => [line.description, line.assigneeId]));
    assert.deepEqual(byName, { Milk: undefined, Eggs: alice.userId });

    // Moving the list itself out of the shared project drops Bob's claim the same way.
    const moved = await request(app)
      .post(`/api/tasks/${taskId}/move-project`)
      .set(auth(alice.token))
      .send({ projectId: elsewhere })
      .expect(200);
    const afterMove = Object.fromEntries((moved.body.task.materials as Line[]).map((line) => [line.description, line.assigneeId]));
    assert.deepEqual(afterMove, { Milk: undefined, Eggs: alice.userId });
  });
});

type Source = { taskId: string; path: string[]; lineId: string; status: string; assigneeId?: string };
type Row = {
  description: string;
  status: string;
  assigneeIds: string[];
  partlyUnassigned: boolean;
  sources: Source[];
};

describe('shopping: who is getting it on merged rows', () => {
  it('reports every assignee of a merged row and keeps them when the row is checked off', async () => {
    const { alice, bob, cara, projectId } = await household('assign-merged');
    await request(app).patch('/api/auth/me').set(auth(bob.token)).send({ displayName: 'Bob B' });
    const t1 = await createList(alice.token, projectId, 'Weekly');
    const t2 = await createList(alice.token, projectId, 'Party');
    const t3 = await createList(alice.token, projectId, 'Picnic');
    const l1 = (await addItem(alice.token, t1, { description: 'Milk', assigneeId: bob.userId }).expect(201)).body.lineId;
    const l2 = (await addItem(alice.token, t2, { description: 'milk', assigneeId: cara.userId }).expect(201)).body.lineId;
    const l3 = (await addItem(alice.token, t3, { description: 'Milk ' }).expect(201)).body.lineId;

    const res = await request(app).get(`/api/projects/${projectId}/shopping`).set(auth(alice.token)).expect(200);
    const row = (res.body.rows as Row[]).find((candidate) => candidate.description.toLowerCase() === 'milk')!;
    assert.equal(row.sources.length, 3);
    assert.deepEqual(row.assigneeIds, [bob.userId, cara.userId].sort());
    assert.equal(row.partlyUnassigned, true);
    const bySource = Object.fromEntries(row.sources.map((source) => [source.lineId, source.assigneeId]));
    assert.deepEqual(bySource, { [l1]: bob.userId, [l2]: cara.userId, [l3]: undefined });
    assert.equal(typeof res.body.people[bob.userId], 'string');
    assert.equal(typeof res.body.people[cara.userId], 'string');

    // Cara (executor) checks the whole row off: one status-only patch per source line, which
    // must not need editor rights or disturb anybody's assignment.
    for (const source of row.sources) {
      await patchItem(cara.token, source.taskId, source.lineId, { status: 'purchased' }, source.path).expect(200);
    }
    assert.equal((await lineOf(alice.token, t1, l1)).assigneeId, bob.userId);
    assert.equal((await lineOf(alice.token, t2, l2)).assigneeId, cara.userId);
    assert.equal((await lineOf(alice.token, t3, l3)).assigneeId, undefined);

    const after = await request(app).get(`/api/projects/${projectId}/shopping`).set(auth(alice.token)).expect(200);
    const done = (after.body.rows as Row[]).find((candidate) => candidate.description.toLowerCase() === 'milk')!;
    assert.equal(done.status, 'purchased');
    // Nothing still needed: the row reports across all its sources.
    assert.deepEqual(done.assigneeIds, [bob.userId, cara.userId].sort());

    // Only the still-needed sources count while something is needed.
    await patchItem(alice.token, t1, l1, { status: 'needed' }).expect(200);
    const again = await request(app).get(`/api/projects/${projectId}/shopping`).set(auth(alice.token)).expect(200);
    const reopened = (again.body.rows as Row[]).find((candidate) => candidate.description.toLowerCase() === 'milk')!;
    assert.deepEqual(reopened.assigneeIds, [bob.userId]);
    assert.equal(reopened.partlyUnassigned, false);
  });

  it('shows an unassigned row exactly as before', async () => {
    const { alice, projectId } = await household('assign-none');
    const taskId = await createList(alice.token, projectId);
    await addItem(alice.token, taskId, { description: 'Salt' }).expect(201);
    const res = await request(app).get('/api/shopping').set(auth(alice.token)).expect(200);
    const row = (res.body.rows as Row[]).find((candidate) => candidate.description === 'Salt')!;
    assert.deepEqual(row.assigneeIds, []);
    assert.equal(row.partlyUnassigned, false);
    assert.deepEqual(res.body.people, {});
  });
});
