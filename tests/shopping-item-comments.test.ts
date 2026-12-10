/**
 * Comments on one shopping item (docs/Shopping_Plan.md §9): a comment carries `materialLineId`,
 * lives in its own thread, notifies who added and who bought the item, goes with the line when it
 * is removed, and is copied into the `shopping_trip` activity when Finish trip takes the line.
 */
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

function auth(token: string) {
  return { Authorization: `Bearer ${token}` };
}

async function registerAndVerify(email: string, password = 'password1234') {
  const { testEmailOutbox } = await import('../src/services/emailService.js');
  const previous = testEmailOutbox.verification.length;
  await request(app).post('/api/auth/register').send({ email, password, acceptLegal: true }).expect(201);
  const token = await waitForNewestToken(() => testEmailOutbox.verification, previous);
  await request(app).post('/api/auth/verify-email').send({ token }).expect(200);
  const login = await request(app).post('/api/auth/login').send({ email, password }).expect(200);
  const me = await request(app).get('/api/auth/me').set(auth(login.body.token)).expect(200);
  return { token: login.body.token as string, userId: me.body.user.id as string, email };
}

async function invite(ownerToken: string, invitee: { token: string; email: string }, projectId: string, role: string) {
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
  return res.body.task as { _id: string; subtasks: Array<{ _id: string }> };
}

async function addItem(token: string, taskId: string, body: Record<string, unknown>, path: string[] = []) {
  const query = path.length > 0 ? `?path=${path.join(',')}` : '';
  const res = await request(app).post(`/api/tasks/${taskId}/materials${query}`).set(auth(token)).send(body).expect(201);
  return res.body.lineId as string;
}

function patchItem(token: string, taskId: string, lineId: string, body: Record<string, unknown>) {
  return request(app).patch(`/api/tasks/${taskId}/materials/${lineId}`).set(auth(token)).send(body);
}

function comment(token: string, taskId: string, body: Record<string, unknown>) {
  return request(app).post(`/api/tasks/${taskId}/comments`).set(auth(token)).send(body);
}

type CommentBody = { _id: string; body: string; materialLineId?: string; subtaskPath: string[] };

async function listComments(token: string, taskId: string, query = '') {
  const res = await request(app).get(`/api/tasks/${taskId}/comments${query}`).set(auth(token)).expect(200);
  return res.body.comments as CommentBody[];
}

describe('shopping item comments', () => {
  it('keeps an item thread apart from the list thread and checks the item exists', async () => {
    const alice = await registerAndVerify('item-comments-scope@example.com');
    const projectId = await createProject(alice.token, 'Household');
    const task = await createTask(alice.token, { title: 'Groceries', projectId, kind: 'shopping' });
    const milk = await addItem(alice.token, task._id, { description: 'Milk' });
    const eggs = await addItem(alice.token, task._id, { description: 'Eggs' });

    const created = await comment(alice.token, task._id, { body: 'Did you get the milk?', materialLineId: milk }).expect(201);
    assert.equal(created.body.comment.materialLineId, milk);
    await comment(alice.token, task._id, { body: 'Whole list note' }).expect(201);
    await comment(alice.token, task._id, { body: 'Free range', materialLineId: eggs }).expect(201);

    const listThread = await listComments(alice.token, task._id);
    assert.deepEqual(listThread.map((c) => c.body), ['Whole list note'], 'item comments stay out of the list thread');

    const milkThread = await listComments(alice.token, task._id, `?materialLineId=${milk}`);
    assert.deepEqual(milkThread.map((c) => c.body), ['Did you get the milk?']);

    const all = await listComments(alice.token, task._id, '?lines=all');
    assert.deepEqual(all.map((c) => c.materialLineId).sort(), [eggs, milk].sort());

    // Unknown item, or an item that is not on that node.
    await comment(alice.token, task._id, { body: 'x', materialLineId: 'nope' }).expect(404);

    // A reply must stay on the same item.
    await comment(alice.token, task._id, {
      body: 'wrong item',
      materialLineId: eggs,
      parentId: created.body.comment._id,
    }).expect(400);
    const reply = await comment(alice.token, task._id, {
      body: 'Yes, lactose free',
      materialLineId: milk,
      parentId: created.body.comment._id,
    }).expect(201);
    assert.equal(reply.body.comment.parentId, created.body.comment._id);
  });

  it('works on a subtask list and notifies who added and who bought the item', async () => {
    const alice = await registerAndVerify('item-comments-owner@example.com');
    const bob = await registerAndVerify('item-comments-buyer@example.com');
    const carol = await registerAndVerify('item-comments-adder@example.com');
    const projectId = await createProject(alice.token, 'Roof');
    await invite(alice.token, bob, projectId, 'executor');
    await invite(alice.token, carol, projectId, 'editor');
    const task = await createTask(alice.token, { title: 'Fix roof', projectId, subtasks: [{ title: 'Flashing' }] });
    const subtaskId = task.subtasks[0]!._id;
    const tape = await addItem(carol.token, task._id, { description: 'Flashing tape' }, [subtaskId]);
    await request(app)
      .patch(`/api/tasks/${task._id}/materials/${tape}?path=${subtaskId}`)
      .set(auth(bob.token))
      .send({ status: 'purchased' })
      .expect(200);

    // The line is on the subtask, so the task's own lines do not have it.
    await comment(alice.token, task._id, { body: 'x', materialLineId: tape }).expect(404);
    await comment(alice.token, task._id, { body: 'Is this the 4-inch one?', materialLineId: tape, subtaskPath: [subtaskId] }).expect(201);

    for (const user of [bob, carol]) {
      const res = await request(app).get('/api/notifications').set(auth(user.token)).expect(200);
      const note = (res.body.notifications as Array<{ type: string; payload: Record<string, unknown> }>).find(
        (n) => n.type === 'task_comment'
      );
      assert.ok(note, `${user.email} is notified`);
      assert.equal(note.payload.materialLineId, tape);
      assert.equal(note.payload.itemDescription, 'Flashing tape');
    }
  });

  it('deletes an item’s comments with the item', async () => {
    const alice = await registerAndVerify('item-comments-delete@example.com');
    const projectId = await createProject(alice.token, 'Household');
    const task = await createTask(alice.token, { title: 'Groceries', projectId, kind: 'shopping' });
    const milk = await addItem(alice.token, task._id, { description: 'Milk' });
    const bread = await addItem(alice.token, task._id, { description: 'Bread' });
    await comment(alice.token, task._id, { body: 'Semi-skimmed', materialLineId: milk }).expect(201);
    await comment(alice.token, task._id, { body: 'Sourdough', materialLineId: bread }).expect(201);

    await request(app).delete(`/api/tasks/${task._id}/materials/${milk}`).set(auth(alice.token)).expect(200);
    const left = await listComments(alice.token, task._id, '?lines=all');
    assert.deepEqual(left.map((c) => c.body), ['Sourdough']);

    // A whole-list save that drops the line takes its comments too.
    await request(app).patch(`/api/tasks/${task._id}`).set(auth(alice.token)).send({ materials: [] }).expect(200);
    assert.deepEqual(await listComments(alice.token, task._id, '?lines=all'), []);
  });

  it('moves comments of bought and skipped items into the trip history on Finish trip', async () => {
    const alice = await registerAndVerify('item-comments-trip@example.com');
    const bob = await registerAndVerify('item-comments-trip-bob@example.com');
    const projectId = await createProject(alice.token, 'Household');
    await invite(alice.token, bob, projectId, 'executor');
    const task = await createTask(alice.token, { title: 'Groceries', projectId, kind: 'shopping' });
    const milk = await addItem(alice.token, task._id, { description: 'Milk' });
    const bread = await addItem(alice.token, task._id, { description: 'Bread' });
    const jam = await addItem(alice.token, task._id, { description: 'Jam' });

    const question = await comment(alice.token, task._id, { body: 'Did you get the milk?', materialLineId: milk }).expect(201);
    await comment(bob.token, task._id, {
      body: 'Yes, got it',
      materialLineId: milk,
      parentId: question.body.comment._id,
    }).expect(201);
    await comment(bob.token, task._id, { body: 'They were out', materialLineId: bread }).expect(201);
    await comment(alice.token, task._id, { body: 'Strawberry please', materialLineId: jam }).expect(201);

    await patchItem(bob.token, task._id, milk, { status: 'purchased' }).expect(200);
    await patchItem(bob.token, task._id, bread, { status: 'skipped' }).expect(200);

    const res = await request(app).post(`/api/tasks/${task._id}/shopping/finish-trip`).set(auth(bob.token)).send({}).expect(200);
    const trip = res.body.trip as {
      items: Array<{ lineId: string; comments?: Array<{ body: string; author: string; userId: string }> }>;
      skipped: Array<{ lineId: string; comments?: Array<{ body: string }> }>;
    };
    const milkEntry = trip.items.find((item) => item.lineId === milk)!;
    assert.deepEqual(milkEntry.comments?.map((c) => c.body), ['Did you get the milk?', 'Yes, got it']);
    assert.equal(milkEntry.comments?.[1]?.userId, bob.userId);
    assert.equal(milkEntry.comments?.[1]?.author, bob.email);
    assert.deepEqual(trip.skipped.find((s) => s.lineId === bread)?.comments?.map((c) => c.body), ['They were out']);

    // The same in the stored activity.
    const activity = await request(app).get(`/api/tasks/${task._id}/activity`).set(auth(alice.token)).expect(200);
    const entry = (activity.body.activity as Array<{ action: string; details: typeof trip }>).find(
      (item) => item.action === 'shopping_trip'
    )!;
    assert.equal(entry.details.items[0]!.comments?.length, 2);

    // The finished items' comments are gone; the item still needed keeps its thread.
    const left = await listComments(alice.token, task._id, '?lines=all');
    assert.deepEqual(left.map((c) => c.body), ['Strawberry please']);
    assert.equal(left[0]!.materialLineId, jam);
  });

  it('keeps at most 20 comments per item in the trip, the newest ones', async () => {
    const { archiveLineComments, TRIP_COMMENTS_PER_LINE } = await import('../src/services/commentCascade.js');
    const alice = await registerAndVerify('item-comments-cap@example.com');
    const projectId = await createProject(alice.token, 'Household');
    const task = await createTask(alice.token, { title: 'Groceries', projectId, kind: 'shopping' });
    const milk = await addItem(alice.token, task._id, { description: 'Milk' });
    for (let i = 0; i < TRIP_COMMENTS_PER_LINE + 2; i++) {
      await comment(alice.token, task._id, { body: `c${i}`, materialLineId: milk }).expect(201);
    }
    const archived = (await archiveLineComments(task._id, [milk])).get(milk)!;
    assert.equal(archived.length, TRIP_COMMENTS_PER_LINE);
    assert.equal(archived[archived.length - 1]!.body, `c${TRIP_COMMENTS_PER_LINE + 1}`);
    assert.equal(archived[0]!.body, 'c2');
  });
});
