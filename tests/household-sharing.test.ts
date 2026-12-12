/**
 * Household default sharing: a user-level set of people that new projects are shared
 * with by default (src/services/householdService.ts).
 *
 * Everything goes through the HTTP API, and every assertion reads the store through the
 * data layer rather than Mongoose, so this file means the same thing under `npm test`
 * (Mongo) and `npm run test:kdb`.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request, { serve } from './helpers/http.js';
import type { Express } from 'express';

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-household-jwt-secret';
process.env.SERVE_CLIENT = 'false';

let mongo: MongoMemoryServer;
let app: Express;
let counter = 0;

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

type TestUser = { userId: string; token: string; email: string };

async function newUser(label: string): Promise<TestUser> {
  const { collection } = await import('../src/data/index.js');
  const { signToken } = await import('../src/auth/jwt.js');
  const email = `household-${label}-${++counter}@example.com`;
  const user = await collection('users').create({ email, passwordHash: 'unused', emailVerified: true });
  const userId = String(user._id);
  return { userId, email, token: signToken({ sub: userId, email }) };
}

async function createProject(
  owner: TestUser,
  body: Record<string, unknown>
): Promise<{ _id: string; shareMode: string } & Record<string, unknown>> {
  const res = await request(app)
    .post('/api/projects')
    .set('Authorization', `Bearer ${owner.token}`)
    .send(body)
    .expect(201);
  return res.body.project;
}

async function storedProject(projectId: string) {
  const { collection } = await import('../src/data/index.js');
  return collection('projects').findById(projectId);
}

async function collaboratorIds(projectId: string): Promise<string[]> {
  const doc = await storedProject(projectId);
  return ((doc?.collaborators as Array<{ userId: string }> | undefined) ?? []).map((c) => c.userId).sort();
}

async function acceptInvite(invitee: TestUser, inviteId: string) {
  await request(app)
    .post(`/api/invites/${inviteId}/accept`)
    .set('Authorization', `Bearer ${invitee.token}`)
    .expect(200);
}

/**
 * Makes `invitee` one of `owner`'s share contacts the ordinary way — an invite to a
 * project, accepted — which is the consent a direct household add requires.
 */
async function establishContact(owner: TestUser, invitee: TestUser): Promise<string> {
  const project = await createProject(owner, { name: 'Introductions', shareMode: 'private' });
  const invite = await request(app)
    .post(`/api/projects/${project._id}/invites`)
    .set('Authorization', `Bearer ${owner.token}`)
    .send({ userId: invitee.userId, role: 'editor' })
    .expect(201);
  await acceptInvite(invitee, invite.body.invite._id);
  return project._id;
}

async function addToHousehold(owner: TestUser, member: TestUser, role = 'editor') {
  await establishContact(owner, member);
  await request(app)
    .post('/api/household')
    .set('Authorization', `Bearer ${owner.token}`)
    .send({ userId: member.userId, role })
    .expect(201);
}

async function visibleProjectIds(viewer: TestUser): Promise<string[]> {
  const res = await request(app)
    .get('/api/projects')
    .set('Authorization', `Bearer ${viewer.token}`)
    .expect(200);
  return res.body.projects.map((p: { _id: string }) => p._id);
}

describe('household default sharing', () => {
  it('removes household-granted access retroactively, but keeps deliberate shares', async () => {
    const alice = await newUser('leave-alice');
    const bob = await newUser('leave-bob');
    await addToHousehold(alice, bob);

    const household = await createProject(alice, { name: 'Weekly shop' });
    const householdChild = await createProject(alice, { name: 'Dairy', parentId: household._id });
    const deliberate = await createProject(alice, {
      name: 'Camping trip',
      shareMode: 'custom',
      collaborators: [{ userId: bob.userId, role: 'editor' }],
    });
    // A "just me" project later shared with Bob by invite: a decision about that project.
    const sharedLater = await createProject(alice, { name: 'Birthday', shareMode: 'private' });
    const invite = await request(app)
      .post(`/api/projects/${sharedLater._id}/invites`)
      .set('Authorization', `Bearer ${alice.token}`)
      .send({ userId: bob.userId })
      .expect(201);
    await acceptInvite(bob, invite.body.invite._id);
    assert.equal((await storedProject(sharedLater._id))?.shareMode, 'custom');

    assert.deepEqual(await collaboratorIds(household._id), [bob.userId]);
    assert.deepEqual(await collaboratorIds(householdChild._id), [bob.userId]);

    await request(app)
      .delete(`/api/household/${bob.userId}`)
      .set('Authorization', `Bearer ${alice.token}`)
      .expect(200);

    assert.deepEqual(
      await collaboratorIds(household._id),
      [],
      'leaving the household removes the projects the household granted'
    );
    assert.deepEqual(await collaboratorIds(householdChild._id), [], 'including their sub-projects');
    assert.deepEqual(
      await collaboratorIds(deliberate._id),
      [bob.userId],
      'a project shared deliberately was a separate decision and survives'
    );
    assert.deepEqual(await collaboratorIds(sharedLater._id), [bob.userId]);

    const visible = await visibleProjectIds(bob);
    assert.equal(visible.includes(household._id), false);
    assert.equal(visible.includes(deliberate._id), true);

    // And it is no longer applied to new projects.
    const after = await createProject(alice, { name: 'Next week' });
    assert.deepEqual(await collaboratorIds(after._id), []);
  });

  it('shares a new project with the household with no extra step', async () => {
    const alice = await newUser('default-alice');
    const bob = await newUser('default-bob');
    await addToHousehold(alice, bob);

    const project = await createProject(alice, { name: 'Weekly shop' });

    assert.equal(project.shareMode, 'household');
    assert.equal((await storedProject(project._id))?.shareMode, 'household');
    assert.deepEqual(await collaboratorIds(project._id), [bob.userId]);
    assert.ok((await visibleProjectIds(bob)).includes(project._id), 'Bob sees it without accepting anything');
  });

  it('keeps a "just me" project private and records the opt-out', async () => {
    const alice = await newUser('private-alice');
    const bob = await newUser('private-bob');
    await addToHousehold(alice, bob);

    const project = await createProject(alice, { name: 'Birthday present', shareMode: 'private' });

    assert.equal(project.shareMode, 'private');
    assert.deepEqual(await collaboratorIds(project._id), []);
    assert.equal((await visibleProjectIds(bob)).includes(project._id), false);
  });

  it('lets a "choose people" project name its own collaborators, among people who consented', async () => {
    const alice = await newUser('custom-alice');
    const bob = await newUser('custom-bob');
    const carol = await newUser('custom-carol');
    const stranger = await newUser('custom-stranger');
    await addToHousehold(alice, bob);
    await establishContact(alice, carol);

    const project = await createProject(alice, {
      name: 'Camping trip',
      shareMode: 'custom',
      collaborators: [{ userId: carol.userId, role: 'viewer' }],
    });
    assert.equal(project.shareMode, 'custom');
    assert.deepEqual(await collaboratorIds(project._id), [carol.userId]);

    // Nobody can be put into a project in someone else's account without consent.
    await request(app)
      .post('/api/projects')
      .set('Authorization', `Bearer ${alice.token}`)
      .send({
        name: 'Uninvited',
        shareMode: 'custom',
        collaborators: [{ userId: stranger.userId, role: 'editor' }],
      })
      .expect(400);
  });

  it('lets parent inheritance win over the household for a sub-project', async () => {
    const alice = await newUser('nested-alice');
    const bob = await newUser('nested-bob');
    const carol = await newUser('nested-carol');
    await addToHousehold(alice, bob);
    await establishContact(alice, carol);

    const group = await createProject(alice, {
      name: 'Holiday',
      shareMode: 'custom',
      collaborators: [{ userId: carol.userId, role: 'editor' }],
    });
    // Even asking for household explicitly: the group decides.
    const child = await createProject(alice, {
      name: 'Food',
      parentId: group._id,
      shareMode: 'household',
    });

    assert.equal(child.shareMode, 'custom');
    assert.deepEqual(await collaboratorIds(child._id), [carol.userId]);
  });

  it('backfills household projects when a member joins, and nothing else', async () => {
    const alice = await newUser('backfill-alice');
    const bob = await newUser('backfill-bob');

    const shared = await createProject(alice, { name: 'Groceries' });
    const sharedChild = await createProject(alice, { name: 'Produce', parentId: shared._id });
    const secret = await createProject(alice, { name: 'Secret', shareMode: 'private' });

    // A project from before households existed has no shareMode at all.
    const { collection } = await import('../src/data/index.js');
    const legacy = await createProject(alice, { name: 'Legacy' });
    await collection('projects').updateOne({ _id: legacy._id }, { $unset: { shareMode: '' } });

    await addToHousehold(alice, bob);

    assert.deepEqual(await collaboratorIds(shared._id), [bob.userId]);
    assert.deepEqual(await collaboratorIds(sharedChild._id), [bob.userId]);
    assert.deepEqual(await collaboratorIds(secret._id), [], 'an opted-out project is not backfilled');
    assert.deepEqual(await collaboratorIds(legacy._id), [], 'a pre-household project is not backfilled');

    const legacyRes = await request(app)
      .get(`/api/projects/${legacy._id}`)
      .set('Authorization', `Bearer ${alice.token}`)
      .expect(200);
    assert.equal(legacyRes.body.project.shareMode, 'custom');
  });

  it('does not opt a pre-household project in when it is edited or moved', async () => {
    // Project saves go through replaceOne, which applies schema defaults: a default of
    // 'household' there would turn any edit of an old private project into consent to share it.
    const alice = await newUser('legacy-alice');
    const bob = await newUser('legacy-bob');
    const { collection } = await import('../src/data/index.js');
    const edited = await createProject(alice, { name: 'Diary' });
    const moved = await createProject(alice, { name: 'Finances' });
    for (const project of [edited, moved]) {
      await collection('projects').updateOne({ _id: project._id }, { $unset: { shareMode: '' } });
    }

    await request(app)
      .patch(`/api/projects/${edited._id}`)
      .set('Authorization', `Bearer ${alice.token}`)
      .send({ name: 'Private diary' })
      .expect(200);
    await request(app)
      .post(`/api/projects/${moved._id}/move`)
      .set('Authorization', `Bearer ${alice.token}`)
      .send({ parentId: null, index: 0 })
      .expect(200);

    await addToHousehold(alice, bob);
    assert.notEqual((await storedProject(edited._id))?.shareMode, 'household');
    assert.notEqual((await storedProject(moved._id))?.shareMode, 'household');
    assert.deepEqual(await collaboratorIds(edited._id), []);
    assert.deepEqual(await collaboratorIds(moved._id), []);
  });

  it('applies a role change across the household projects', async () => {
    const alice = await newUser('role-alice');
    const bob = await newUser('role-bob');
    await addToHousehold(alice, bob, 'editor');

    const project = await createProject(alice, { name: 'Weekly shop' });

    const res = await request(app)
      .patch(`/api/household/${bob.userId}`)
      .set('Authorization', `Bearer ${alice.token}`)
      .send({ role: 'viewer' })
      .expect(200);
    assert.equal(res.body.members[0].role, 'viewer');

    const doc = await storedProject(project._id);
    const collaborators = doc?.collaborators as Array<{ userId: string; role: string }>;
    assert.equal(collaborators.find((c) => c.userId === bob.userId)?.role, 'viewer');
  });

  it('refuses yourself, strangers, and unknown members', async () => {
    const alice = await newUser('refuse-alice');
    const stranger = await newUser('refuse-stranger');

    await request(app)
      .post('/api/household')
      .set('Authorization', `Bearer ${alice.token}`)
      .send({ userId: alice.userId })
      .expect(400);

    // Adding someone directly would put Alice's projects in their account unasked.
    await request(app)
      .post('/api/household')
      .set('Authorization', `Bearer ${alice.token}`)
      .send({ userId: stranger.userId })
      .expect(403);

    await request(app)
      .patch(`/api/household/${stranger.userId}`)
      .set('Authorization', `Bearer ${alice.token}`)
      .send({ role: 'viewer' })
      .expect(404);
    await request(app)
      .delete(`/api/household/${stranger.userId}`)
      .set('Authorization', `Bearer ${alice.token}`)
      .expect(404);
  });

  it('persists addToHousehold through the /collaborators route', async () => {
    // zod strips unknown keys, so a schema on this path without `addToHousehold`
    // silently turns every household invite into a plain project share. Assert the
    // stored invite document, not just the 201.
    const alice = await newUser('route-alice');
    const bob = await newUser('route-bob');
    const project = await createProject(alice, { name: 'Groceries' });

    const invite = await request(app)
      .post(`/api/projects/${project._id}/collaborators`)
      .set('Authorization', `Bearer ${alice.token}`)
      .send({ userId: bob.userId, role: 'editor', addToHousehold: true })
      .expect(201);

    const { collection } = await import('../src/data/index.js');
    const doc = await collection('invites').findById(invite.body.invite._id);
    assert.equal(doc?.addToHousehold, true);
    assert.equal(invite.body.invite.addToHousehold, true);
  });

  it('puts the invitee in the household when they accept a household invite', async () => {
    const alice = await newUser('invite-alice');
    const bob = await newUser('invite-bob');
    const project = await createProject(alice, { name: 'Groceries' });

    const invite = await request(app)
      .post(`/api/projects/${project._id}/invites`)
      .set('Authorization', `Bearer ${alice.token}`)
      .send({ email: bob.email, role: 'executor', addToHousehold: true })
      .expect(201);

    const { collection } = await import('../src/data/index.js');
    assert.equal((await collection('invites').findById(invite.body.invite._id))?.addToHousehold, true);

    // Created before Bob accepts: backfilled on acceptance.
    const later = await createProject(alice, { name: 'Hardware' });
    await acceptInvite(bob, invite.body.invite._id);

    const members = await request(app)
      .get('/api/household')
      .set('Authorization', `Bearer ${alice.token}`)
      .expect(200);
    assert.deepEqual(
      members.body.members.map((m: { userId: string; role: string; email: string }) => [m.userId, m.role, m.email]),
      [[bob.userId, 'executor', bob.email]]
    );
    assert.deepEqual(await collaboratorIds(later._id), [bob.userId]);
  });

  it('a plain invite does not join the household', async () => {
    const alice = await newUser('plain-alice');
    const bob = await newUser('plain-bob');
    await establishContact(alice, bob);

    const members = await request(app)
      .get('/api/household')
      .set('Authorization', `Bearer ${alice.token}`)
      .expect(200);
    assert.deepEqual(members.body.members, []);
    const project = await createProject(alice, { name: 'Groceries' });
    assert.deepEqual(await collaboratorIds(project._id), []);
  });

  it('sends a household invite from household settings, anchored on a household project', async () => {
    const alice = await newUser('settings-alice');
    const bob = await newUser('settings-bob');

    // Nothing to anchor the invite on yet.
    await createProject(alice, { name: 'Private', shareMode: 'private' });
    await request(app)
      .post('/api/household/invites')
      .set('Authorization', `Bearer ${alice.token}`)
      .send({ email: bob.email })
      .expect(409);

    const groceries = await createProject(alice, { name: 'Groceries' });
    const invite = await request(app)
      .post('/api/household/invites')
      .set('Authorization', `Bearer ${alice.token}`)
      .send({ email: bob.email, role: 'editor' })
      .expect(201);
    assert.equal(invite.body.invite.projectId, groceries._id);

    const { collection } = await import('../src/data/index.js');
    assert.equal((await collection('invites').findById(invite.body.invite._id))?.addToHousehold, true);

    await acceptInvite(bob, invite.body.invite._id);
    const members = await request(app)
      .get('/api/household')
      .set('Authorization', `Bearer ${alice.token}`)
      .expect(200);
    assert.deepEqual(members.body.members.map((m: { userId: string }) => m.userId), [bob.userId]);
  });

  it('stops following the household once moved under a parent', async () => {
    const alice = await newUser('move-alice');
    const bob = await newUser('move-bob');
    const group = await createProject(alice, { name: 'Group', shareMode: 'private' });
    const project = await createProject(alice, { name: 'Groceries' });

    await request(app)
      .post(`/api/projects/${project._id}/move`)
      .set('Authorization', `Bearer ${alice.token}`)
      .send({ parentId: group._id })
      .expect(200);
    assert.equal((await storedProject(project._id))?.shareMode, 'custom');

    await addToHousehold(alice, bob);
    assert.deepEqual(await collaboratorIds(project._id), [], 'the private group decides, not the household');
  });

  it('keeps the default project out of the household', async () => {
    const alice = await newUser('inbox-alice');
    const { projectService } = await import('../src/services/projectService.js');
    const defaultId = await projectService.ensureDefaultProject(alice.userId);
    assert.equal((await storedProject(defaultId))?.shareMode, 'private');
  });
});
