import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { makePeer, type Peer } from './helpers/syncHarness.ts';
import { HubAuthorizer } from '../src/sync/hub.ts';
import { LoopbackTransport } from '../src/sync/transport.ts';
import type { SyncResult } from '../src/sync/types.ts';

let hub: Peer;
let alice: Peer;
let bob: Peer;
let projectId: string;

function as(user: string, device: Peer): () => Promise<SyncResult> {
  return () => device.engine.syncWith(new LoopbackTransport(hub.engine.service(new HubAuthorizer(hub.store, user))));
}

async function sharedProject(role: string) {
  const project = await hub.store.collection('projects').create({
    userId: 'alice',
    name: 'Shared',
    collaborators: [{ userId: 'bob', role }],
  });
  projectId = String(project._id);
  await hub.engine.capture();
}

beforeEach(async () => {
  hub = await makePeer('hub', { role: 'hub' });
  alice = await makePeer('alice-laptop');
  bob = await makePeer('bob-phone');
});

describe('hub authorization', () => {
  it('lets a user push and pull their own documents', async () => {
    await alice.store.collection('tasks').create({ userId: 'alice', title: 'mine' });
    const result = await as('alice', alice)();
    assert.equal(result.rejected.length, 0);
    assert.equal(hub.inner.count('tasks'), 1);

    const second = await makePeer('alice-phone');
    await as('alice', second)();
    assert.equal(second.inner.count('tasks'), 1);
  });

  it('never shows one user another user\'s documents', async () => {
    await hub.store.collection('tasks').create({ userId: 'alice', title: 'alice private' });
    await hub.store.collection('tasks').create({ userId: 'bob', title: 'bob private' });
    await as('bob', bob)();
    const titles = (await bob.inner.collection('tasks').find({})).map((t) => t.title);
    assert.deepEqual(titles, ['bob private']);
  });

  it('rejects a push of documents owned by someone else, including a forged scope', async () => {
    const forged = await bob.store.collection('tasks').create({ userId: 'alice', title: 'planted' });
    const result = await as('bob', bob)();
    assert.equal(result.rejected.length, 1);
    assert.match(result.rejected[0]!.reason, /another user/);
    assert.equal(hub.inner.count('tasks'), 0);
    assert.ok(forged);
  });

  it('rejects an attempt to take over an existing document', async () => {
    const task = await hub.store.collection('tasks').create({ userId: 'alice', title: 'alice task' });
    await hub.engine.capture();
    // bob fabricates a wire doc for alice's id with newer stamps
    const evil = await makePeer('evil');
    await evil.store.collection('tasks').create({ _id: String(task._id), userId: 'bob', title: 'bob owns now' });
    const result = await as('bob', evil)();
    assert.equal(result.rejected.length, 1);
    assert.equal((await hub.inner.collection('tasks').findById(String(task._id)))?.title, 'alice task');
  });

  it('gives collaborators the shared project and its tasks, and nothing else', async () => {
    await sharedProject('viewer');
    await hub.store.collection('tasks').create({ userId: 'alice', projectId, title: 'in project' });
    await hub.store.collection('tasks').create({ userId: 'alice', title: 'alice only' });
    await as('bob', bob)();
    assert.equal(bob.inner.count('projects'), 1);
    assert.deepEqual((await bob.inner.collection('tasks').find({})).map((t) => t.title), ['in project']);
  });

  it('viewers cannot push edits, new tasks or deletes', async () => {
    await sharedProject('viewer');
    const task = await hub.store.collection('tasks').create({ userId: 'alice', projectId, title: 'original' });
    await as('bob', bob)();
    await bob.store.collection('tasks').updateOne({ _id: task._id }, { $set: { title: 'hacked' } });
    await bob.store.collection('tasks').create({ userId: 'bob', projectId, title: 'new' });
    const result = await as('bob', bob)();
    assert.equal(result.rejected.length, 2);
    assert.equal((await hub.inner.collection('tasks').findById(String(task._id)))?.title, 'original');
    assert.equal(hub.inner.count('tasks'), 1);

    await bob.store.collection('tasks').deleteOne({ _id: task._id });
    const del = await as('bob', bob)();
    assert.ok(del.rejected.length >= 1);
    assert.ok(await hub.inner.collection('tasks').findById(String(task._id)));
  });

  it('executors may report progress but not edit content or create tasks', async () => {
    await sharedProject('executor');
    const task = await hub.store.collection('tasks').create({ userId: 'alice', projectId, title: 'do it', status: 'todo' });
    await as('bob', bob)();

    await bob.store.collection('tasks').updateOne({ _id: task._id }, { $set: { status: 'in_progress' } });
    const ok = await as('bob', bob)();
    assert.equal(ok.rejected.length, 0);
    assert.equal((await hub.inner.collection('tasks').findById(String(task._id)))?.status, 'in_progress');

    await bob.store.collection('tasks').updateOne({ _id: task._id }, { $set: { title: 'rewritten' } });
    await bob.store.collection('tasks').create({ userId: 'bob', projectId, title: 'new' });
    const bad = await as('bob', bob)();
    assert.equal(bad.rejected.length, 2);
    assert.equal((await hub.inner.collection('tasks').findById(String(task._id)))?.title, 'do it');
  });

  it('executors may check items off while the owner edits the list, but not edit, add or remove items', async () => {
    await sharedProject('executor');
    const item = (id: string, description: string) => ({ _id: id, description, quantity: 1, unitPrice: 2 });
    const task = await hub.store.collection('tasks').create({
      userId: 'alice',
      projectId,
      title: 'Roof',
      materials: [item('m1', 'Nails'), item('m2', 'Tarp')],
    });
    await as('bob', bob)();
    const edit = async (peer: Peer, change: (items: Record<string, unknown>[]) => Record<string, unknown>[]) => {
      const doc = await peer.store.collection('tasks').findById(String(task._id));
      const materials = change(structuredClone(doc!.materials as Record<string, unknown>[]));
      await peer.store.collection('tasks').updateOne({ _id: task._id }, { $set: { materials } });
    };
    const onHub = async () =>
      (await hub.inner.collection('tasks').findById(String(task._id)))!.materials as Array<Record<string, unknown>>;

    // Offline check-off by bob, while alice adds an item and renames another.
    await edit(bob, (items) =>
      items.map((i) => (i._id === 'm1' ? { ...i, status: 'purchased', purchasedBy: 'bob', purchasedAt: new Date(), actualUnitPrice: 3 } : i))
    );
    await edit(hub, (items) => [...items.map((i) => (i._id === 'm2' ? { ...i, description: 'Big tarp' } : i)), item('m3', 'Caulk')]);
    const ok = await as('bob', bob)();
    assert.equal(ok.rejected.length, 0);
    const merged = await onHub();
    assert.deepEqual(merged.map((i) => i.description), ['Nails', 'Big tarp', 'Caulk']);
    assert.equal(merged[0]!.status, 'purchased');
    assert.equal(merged[0]!.purchasedBy, 'bob');

    const refused = async (change: Parameters<typeof edit>[1], reason: RegExp) => {
      const device = await makePeer(`bob-${Math.random()}`);
      await as('bob', device)();
      await edit(device, change);
      const before = await onHub();
      const result = await as('bob', device)();
      assert.equal(result.rejected.length, 1);
      assert.match(result.rejected[0]!.reason, reason);
      assert.deepEqual(await onHub(), before);
    };
    await refused((items) => items.map((i) => (i._id === 'm2' ? { ...i, quantity: 50 } : i)), /change an item's quantity/);
    await refused((items) => [...items, item('m9', 'Beer')], /add or remove/);
    await refused((items) => items.filter((i) => i._id !== 'm2'), /add or remove/);
    await refused((items) => items.map((i) => (i._id === 'm2' ? { ...i, status: 'purchased', purchasedBy: 'alice' } : i)), /as themselves/);
  });

  describe('who is getting an item (assigneeId)', () => {
    const item = (id: string, extra: Record<string, unknown> = {}) => ({ _id: id, description: id, quantity: 1, unitPrice: 1, ...extra });
    const sub = (materials: unknown[]) => [{ _id: 's1', title: 'Buy', materials, steps: [], subtasks: [] }];
    async function listFor(role: string) {
      await sharedProject(role);
      const task = await hub.store.collection('tasks').create({
        userId: 'alice',
        projectId,
        title: 'Weekly',
        materials: [item('m1'), item('m2', { assigneeId: 'alice' }), item('m3', { assigneeId: 'zed' })],
        subtasks: sub([item('n1')]),
      });
      await hub.engine.capture();
      const onHub = async () => (await hub.inner.collection('tasks').findById(String(task._id)))!;
      /** Bob changes the list on a fresh device and pushes; what the hub said. */
      const push = async (change: (doc: Record<string, unknown>) => Record<string, unknown>) => {
        const device = await makePeer(`bob-${Math.random()}`);
        await as('bob', device)();
        const doc = structuredClone(await device.store.collection('tasks').findById(String(task._id)))!;
        await device.store.collection('tasks').updateOne({ _id: task._id }, { $set: change(doc as Record<string, unknown>) });
        const before = await onHub();
        const result = await as('bob', device)();
        return { result, before, after: await onHub() };
      };
      const items = (fn: (i: Record<string, unknown>) => Record<string, unknown>) => (doc: Record<string, unknown>) => ({
        materials: (doc.materials as Record<string, unknown>[]).map(fn),
      });
      const subItems = (fn: (i: Record<string, unknown>) => Record<string, unknown>) => (doc: Record<string, unknown>) => ({
        subtasks: (doc.subtasks as Array<Record<string, unknown>>).map((s) => ({ ...s, materials: (s.materials as Record<string, unknown>[]).map(fn) })),
      });
      const set = (id: string, assigneeId: string | undefined) => (i: Record<string, unknown>) => {
        if (i._id !== id) return i;
        const { assigneeId: _drop, ...rest } = i;
        return assigneeId === undefined ? rest : { ...rest, assigneeId };
      };
      const refused = async (change: Parameters<typeof push>[0], reason: RegExp) => {
        const { result, before, after } = await push(change);
        assert.equal(result.rejected.length, 1, 'refused');
        assert.match(result.rejected[0]!.reason, reason);
        assert.deepEqual(after, before, 'hub unchanged');
      };
      const accepted = async (change: Parameters<typeof push>[0]) => {
        const { result } = await push(change);
        assert.deepEqual(result.rejected, []);
        return onHub();
      };
      return { items, subItems, set, refused, accepted };
    }
    const assigneeOf = (doc: Record<string, unknown>, id: string) =>
      (doc.materials as Array<Record<string, unknown>>).find((i) => i._id === id)!.assigneeId;

    it("refuses an executor's push that assigns an item to someone else", async () => {
      const { items, subItems, set, refused, accepted } = await listFor('executor');
      // Someone else on an unclaimed item, on the task and on a subtask.
      await refused(items(set('m1', 'alice')), /claim items for themselves/);
      await refused(subItems(set('n1', 'alice')), /claim items for themselves/);
      // Taking over or dropping someone else's claim.
      await refused(items(set('m2', 'bob')), /claim items for themselves/);
      await refused(items(set('m2', undefined)), /claim items for themselves/);
      // "I'll get it", and letting go of it again.
      assert.equal(assigneeOf(await accepted(items(set('m1', 'bob'))), 'm1'), 'bob');
      assert.equal(assigneeOf(await accepted(items(set('m1', undefined))), 'm1'), undefined);
      const claimed = await accepted(subItems(set('n1', 'bob')));
      assert.equal(((claimed.subtasks as any[])[0].materials[0] as Record<string, unknown>).assigneeId, 'bob');
    });

    it('fails closed: an editor may only assign people the hub knows can see the list', async () => {
      const { items, subItems, set, refused, accepted } = await listFor('editor');
      await refused(items(set('m1', 'carol')), /someone who can see the list/);
      await refused(subItems(set('n1', 'carol')), /someone who can see the list/);
      assert.equal(assigneeOf(await accepted(items(set('m1', 'alice'))), 'm1'), 'alice');
      // A claim that was already there is not re-checked: zed left, the list still saves.
      const renamed = await accepted((doc) => ({
        materials: (doc.materials as Record<string, unknown>[]).map((i) => (i._id === 'm3' ? { ...i, description: 'Milk' } : i)),
      }));
      assert.equal(assigneeOf(renamed, 'm3'), 'zed');
    });

    it('fails closed when the project is not on the hub yet, and on personal tasks', async () => {
      await bob.store.collection('tasks').create({ userId: 'bob', projectId: 'p-not-pushed', title: 'Early', materials: [item('m1', { assigneeId: 'alice' })] });
      await bob.store.collection('tasks').create({ userId: 'bob', title: 'Mine', materials: [item('m1', { assigneeId: 'alice' })] });
      await bob.store.collection('tasks').create({ userId: 'bob', title: 'Fine', materials: [item('m1', { assigneeId: 'bob' })] });
      const result = await as('bob', bob)();
      assert.equal(result.rejected.length, 2);
      for (const r of result.rejected) assert.match(r.reason, /someone who can see the list/);
      assert.deepEqual((await hub.inner.collection('tasks').find({})).map((t) => t.title), ['Fine']);
    });
  });

  it('editors can edit and create; only owners may change membership', async () => {
    await sharedProject('editor');
    const task = await hub.store.collection('tasks').create({ userId: 'alice', projectId, title: 'shared task' });
    await as('bob', bob)();
    await bob.store.collection('tasks').updateOne({ _id: task._id }, { $set: { title: 'edited by bob' } });
    await bob.store.collection('tasks').create({ userId: 'bob', projectId, title: 'bob adds' });
    const ok = await as('bob', bob)();
    assert.equal(ok.rejected.length, 0);
    assert.equal(hub.inner.count('tasks'), 2);

    await bob.store.collection('projects').updateOne(
      { _id: projectId },
      { $set: { collaborators: [{ userId: 'bob', role: 'manager' }] } }
    );
    const escalate = await as('bob', bob)();
    assert.equal(escalate.rejected.length, 1);
    const project = await hub.inner.collection('projects').findById(projectId);
    assert.deepEqual(project?.collaborators, [{ userId: 'bob', role: 'editor' }]);
  });

  it('a user with no role in the project is rejected and cannot read it', async () => {
    await sharedProject('editor');
    const carol = await makePeer('carol');
    await as('carol', carol)();
    assert.equal(carol.inner.count('projects'), 0);
    await carol.store.collection('tasks').create({ userId: 'carol', projectId, title: 'sneaky' });
    const result = await as('carol', carol)();
    assert.equal(result.rejected.length, 1);
    assert.match(result.rejected[0]!.reason, /not a member/);
  });

  it('picks up newly granted access on the next sync', async () => {
    const project = await hub.store.collection('projects').create({ userId: 'alice', name: 'Later', collaborators: [] });
    await hub.store.collection('tasks').create({ userId: 'alice', projectId: String(project._id), title: 't' });
    await as('bob', bob)();
    assert.equal(bob.inner.count('tasks'), 0);

    await hub.store.collection('projects').updateOne(
      { _id: project._id },
      { $set: { collaborators: [{ userId: 'bob', role: 'viewer' }] } }
    );
    await as('bob', bob)();
    assert.equal(bob.inner.count('tasks'), 1, 'scope change restarted the pull from the beginning');
  });
  it('replicates task photos to project members and holds pushes to the photo role rules', async () => {
    await sharedProject('executor');
    const task = await hub.store.collection('tasks').create({ userId: 'alice', projectId, title: 'roof' });
    const photo = (key: string, role: string, createdBy: string) => ({
      taskId: String(task._id),
      role,
      storageKey: `attachments/${key}.jpg`,
      thumbKey: `attachments/${key}.thumb.jpg`,
      contentType: 'image/jpeg',
      width: 1,
      height: 1,
      bytes: 1,
      sha256: key,
      createdBy,
    });
    const reference = await hub.store.collection('attachments').create(photo('aa', 'reference', 'alice'));
    await hub.engine.capture();
    await as('bob', bob)();
    assert.equal(bob.inner.count('attachments'), 1, 'the photo document follows its task to members');

    // An executor may add a purchased photo of their own, but not a reference photo,
    // and may not edit alice's.
    await bob.store.collection('attachments').create(photo('bb', 'purchased', 'bob'));
    const ok = await as('bob', bob)();
    assert.equal(ok.rejected.length, 0);
    assert.equal(hub.inner.count('attachments'), 2);

    await bob.store.collection('attachments').create(photo('cc', 'reference', 'bob'));
    await bob.store.collection('attachments').updateOne({ _id: reference._id }, { $set: { caption: 'mine now' } });
    const bad = await as('bob', bob)();
    assert.equal(bad.rejected.length, 2);
    assert.equal(hub.inner.count('attachments'), 2);
    assert.equal((await hub.inner.collection('attachments').findById(String(reference._id)))?.caption, undefined);
  });
  it('replicates a project\'s stores and locations to members; executors use them, editors manage them', async () => {
    await sharedProject('executor');
    const store = await hub.store.collection('stores').create({
      projectId,
      userId: 'alice',
      name: 'Home Depot',
      nameKey: 'home depot',
      categoryOrder: [],
      recentTrips: [],
    });
    await hub.store.collection('storeLocations').create({
      storeId: String(store._id),
      projectId,
      userId: 'alice',
      itemKey: 'roofing nails',
      description: 'Roofing nails',
      aisle: '24',
      updatedBy: 'alice',
    });
    await hub.store.collection('stores').create({ userId: 'alice', name: 'Private', nameKey: 'private' });
    await hub.engine.capture();
    await as('bob', bob)();
    assert.equal(bob.inner.count('stores'), 1, 'only the shared project\'s store reaches the member');
    assert.equal(bob.inner.count('storeLocations'), 1);

    // An executor records where things are and sets "I'm here now"...
    await bob.store.collection('storeLocations').create({
      storeId: String(store._id),
      projectId,
      userId: 'bob',
      itemKey: 'tarp',
      description: 'Tarp',
      aisle: '3',
      updatedBy: 'bob',
    });
    await bob.store.collection('stores').updateOne({ _id: store._id }, { $set: { geo: { lat: 1, lng: 2 } } });
    const ok = await as('bob', bob)();
    assert.equal(ok.rejected.length, 0);
    assert.equal(hub.inner.count('storeLocations'), 2);

    // ...but may not rename the store.
    await bob.store.collection('stores').updateOne({ _id: store._id }, { $set: { name: 'Mine', nameKey: 'mine' } });
    const bad = await as('bob', bob)();
    assert.equal(bad.rejected.length, 1);
    assert.match(bad.rejected[0]!.reason, /executors may not change/);
    assert.equal((await hub.inner.collection('stores').findById(String(store._id)))?.name, 'Home Depot');
  });

  it('keeps viewers from recording store locations', async () => {
    await sharedProject('viewer');
    const store = await hub.store.collection('stores').create({ projectId, userId: 'alice', name: 'Lidl', nameKey: 'lidl' });
    await hub.engine.capture();
    await as('bob', bob)();
    await bob.store.collection('storeLocations').create({
      storeId: String(store._id),
      projectId,
      userId: 'bob',
      itemKey: 'milk',
      description: 'Milk',
      updatedBy: 'bob',
    });
    const result = await as('bob', bob)();
    assert.equal(result.rejected.length, 1);
    assert.equal(hub.inner.count('storeLocations'), 0);
  });
});
