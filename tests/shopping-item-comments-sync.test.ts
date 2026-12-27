/**
 * Item comments when a device removes the lines (docs/Shopping_Plan.md §9). A phone in local
 * mode finishes a trip or removes an item in its own database and pushes the task; it knows
 * nothing of comments, which only the server writes. The hub's afterApply keeps the finished
 * items' comments in the trip history and deletes the rest, and the deletes reach the phone.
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
import { HttpSyncTransport } from '../src/sync/transport.ts';

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-item-comments-sync-jwt-secret';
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
type TripComment = { userId: string; body: string };
type Trip = { items: Array<{ lineId: string; comments?: TripComment[] }>; skipped: Array<{ lineId: string; comments?: TripComment[] }> };

async function newUser(label: string): Promise<TestUser> {
  const { collection } = await import('../src/data/index.ts');
  const { signToken } = await import('../src/auth/jwt.ts');
  const email = `icsync-${label}-${++counter}@example.com`;
  const user = await collection('users').create({ email, passwordHash: 'unused', emailVerified: true });
  const userId = String(user._id);
  return { userId, token: signToken({ sub: userId, email }) };
}

const auth = (user: TestUser) => ({ Authorization: `Bearer ${user.token}` });

function sync(device: Peer, user: TestUser) {
  return device.engine.syncWith(new HttpSyncTransport({ baseUrl, getToken: () => user.token }));
}

/** A household list with Milk, Bread and Jam, a comment on each, made over REST. */
async function listWithComments(owner: TestUser, members: Array<{ user: TestUser; role: string }> = []) {
  const project = await request(app).post('/api/projects').set(auth(owner)).send({ name: 'Household' }).expect(201);
  const projectId = project.body.project._id as string;
  if (members.length > 0) {
    const { collection } = await import('../src/data/index.ts');
    await collection('projects').updateOne(
      { _id: projectId },
      { $set: { collaborators: members.map((m) => ({ userId: m.user.userId, role: m.role })) } }
    );
  }
  const task = await request(app).post('/api/tasks').set(auth(owner)).send({ title: 'Groceries', projectId, kind: 'shopping' }).expect(201);
  const taskId = task.body.task._id as string;
  const ids: Record<string, string> = {};
  for (const description of ['Milk', 'Bread', 'Jam']) {
    const res = await request(app).post(`/api/tasks/${taskId}/materials`).set(auth(owner)).send({ description }).expect(201);
    ids[description] = res.body.lineId as string;
    await request(app)
      .post(`/api/tasks/${taskId}/comments`)
      .set(auth(owner))
      .send({ body: `About ${description}`, materialLineId: ids[description] })
      .expect(201);
  }
  return { projectId, taskId, ids };
}

async function serverLineComments(taskId: string) {
  const { collection } = await import('../src/data/index.ts');
  return collection('comments').find({ taskId, materialLineId: { $exists: true } });
}

async function serverTrips(taskId: string) {
  const { collection } = await import('../src/data/index.ts');
  return (await collection('activities').find({ taskId, action: 'shopping_trip' })) as Array<{ details: Trip }>;
}

/** What localShopping.finishShoppingTrip writes: the list without finished lines, and the trip. */
async function finishTripOnPhone(phone: Peer, user: TestUser, taskId: string, bought: string[], skipped: string[]) {
  const tasks = phone.store.collection('tasks');
  const task = (await tasks.findById(taskId)) as { materials: Array<{ _id: string; description: string }> };
  assert.ok(task, 'the phone has the list');
  const finished = new Set([...bought, ...skipped]);
  await tasks.updateOne({ _id: taskId }, { $set: { materials: task.materials.filter((l) => !finished.has(String(l._id))) } });
  const describe = (id: string) => task.materials.find((l) => String(l._id) === id)?.description ?? '';
  await phone.store.collection('activities').create({
    taskId,
    userId: user.userId,
    action: 'shopping_trip',
    source: 'user',
    details: {
      store: null,
      total: 0,
      estimate: 0,
      items: bought.map((lineId) => ({ lineId, description: describe(lineId), quantity: 1, unitPrice: 0, lineTotal: 0 })),
      skipped: skipped.map((lineId) => ({ lineId, description: describe(lineId) })),
      checkOffOrder: bought,
      buyers: [user.userId],
      finishedBy: user.userId,
      finishedAt: new Date().toISOString(),
    },
  });
}

describe('item comments when a phone removes the lines', () => {
  it('keeps the comments of a trip finished on the phone in that trip, and the phone loses them too', async () => {
    const alice = await newUser('owner');
    const { taskId, ids } = await listWithComments(alice);
    const phone = await makePeer(`phone-${++counter}`);
    await sync(phone, alice);
    assert.equal((await phone.store.collection('comments').find({ taskId })).length, 3, 'the phone has the comments');

    await finishTripOnPhone(phone, alice, taskId, [ids.Milk!], [ids.Bread!]);
    await sync(phone, alice);

    const [trip] = await serverTrips(taskId);
    assert.ok(trip, 'the phone’s trip reached the server');
    assert.deepEqual(trip.details.items[0]!.comments?.map((c) => c.body), ['About Milk']);
    assert.deepEqual(trip.details.skipped[0]!.comments?.map((c) => c.body), ['About Bread']);
    assert.deepEqual((await serverLineComments(taskId)).map((c) => c.body), ['About Jam'], 'the item still needed keeps its thread');

    await sync(phone, alice);
    const onPhone = await phone.store.collection('comments').find({ taskId });
    assert.deepEqual(onPhone.map((c) => c.body), ['About Jam'], 'the deletes replicate to the phone');
    const phoneTrip = (await phone.store.collection('activities').find({ taskId, action: 'shopping_trip' }))[0] as { details: Trip };
    assert.deepEqual(phoneTrip.details.items[0]!.comments?.map((c) => c.body), ['About Milk'], 'and so does the archived trip');

    // Settling again (a re-push, a second round) changes nothing.
    const { settleLineCommentsAfterSync } = await import('../src/services/commentCascade.ts');
    await settleLineCommentsAfterSync([{ coll: 'tasks', id: taskId }]);
    const [again] = await serverTrips(taskId);
    assert.equal(again!.details.items[0]!.comments?.length, 1);
  });

  it('deletes the comments of an item removed on the phone', async () => {
    const alice = await newUser('remover');
    const { taskId, ids } = await listWithComments(alice);
    const phone = await makePeer(`phone-${++counter}`);
    await sync(phone, alice);

    const tasks = phone.store.collection('tasks');
    const task = (await tasks.findById(taskId)) as { materials: Array<{ _id: string }> };
    await tasks.updateOne({ _id: taskId }, { $set: { materials: task.materials.filter((l) => String(l._id) !== ids.Bread) } });
    await sync(phone, alice);

    assert.deepEqual((await serverLineComments(taskId)).map((c) => c.body).sort(), ['About Jam', 'About Milk']);
    assert.equal((await serverTrips(taskId)).length, 0, 'no trip invented');
    await sync(phone, alice);
    assert.deepEqual((await phone.store.collection('comments').find({ taskId })).map((c) => c.body).sort(), ['About Jam', 'About Milk']);
  });

  it('archives an executor’s trip once: the server finishes it, and later pushes add nothing', async () => {
    const alice = await newUser('lister');
    const bob = await newUser('shopper');
    const { taskId, ids } = await listWithComments(alice, [{ user: bob, role: 'executor' }]);
    const phone = await makePeer(`phone-${++counter}`);
    await sync(phone, bob);

    // Bob checks Milk off on the phone; his trip is finished by the server (canFinishTripHere is false).
    const tasks = phone.store.collection('tasks');
    const task = (await tasks.findById(taskId)) as { materials: Array<Record<string, unknown>> };
    await tasks.updateOne(
      { _id: taskId },
      { $set: { materials: task.materials.map((l) => (String(l._id) === ids.Milk ? { ...l, status: 'purchased', purchasedBy: bob.userId } : l)) } }
    );
    await sync(phone, bob);
    await request(app).post(`/api/tasks/${taskId}/shopping/finish-trip`).set(auth(bob)).send({}).expect(200);
    await sync(phone, bob);
    // A later push from the phone touches the task again.
    const after = (await tasks.findById(taskId)) as { materials: Array<Record<string, unknown>> };
    await tasks.updateOne({ _id: taskId }, { $set: { materials: after.materials.map((l) => (String(l._id) === ids.Jam ? { ...l, status: 'purchased' } : l)) } });
    await sync(phone, bob);

    const trips = await serverTrips(taskId);
    assert.equal(trips.length, 1);
    assert.deepEqual(trips[0]!.details.items[0]!.comments?.map((c) => c.body), ['About Milk'], 'archived once, no duplicates');
    assert.deepEqual((await serverLineComments(taskId)).map((c) => c.body).sort(), ['About Bread', 'About Jam']);
    assert.equal((await phone.store.collection('comments').find({ taskId })).length, 2);
  });
});
