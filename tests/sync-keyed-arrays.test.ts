/**
 * Per-element merge of keyed arrays (task `materials` and `steps`), shopping plan
 * Phase 8a: two people working the same list offline, then syncing through a hub.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { link, makePeer, settle, snapshot, type Peer } from './helpers/syncHarness.ts';
import { recKey, MemoryMetaStore } from '../src/sync/meta.ts';
import { mergeRecords } from '../src/sync/merge.ts';
import { SyncEngine } from '../src/sync/engine.ts';
import { SyncDataStore } from '../src/sync/tracker.ts';
import { createDefaultDerived } from '../src/sync/derived.ts';
import { shoppingPercent } from '../src/utils/materialLine.ts';
import type { Doc } from '../src/data/types.ts';

const USER = 'u1';

/** A clock all peers of a test share, so "later" is under the test's control. */
function clock(start = 1_700_000_000_000) {
  const state = { now: start };
  return { now: () => state.now, advance: (ms = 1000) => (state.now += ms) };
}

function line(id: string, description: string, extra: Doc = {}): Doc {
  return { _id: id, description, quantity: 1, unitPrice: 5, ...extra };
}

async function task(peer: Peer, id: string): Promise<Doc> {
  const doc = await peer.inner.collection('tasks').findById(id);
  assert.ok(doc, `task ${id} on ${peer.name}`);
  return doc;
}

/** A local load-modify-save of one array, as the item endpoints do in local mode. */
async function editArray(peer: Peer, id: string, field: 'materials' | 'steps', edit: (items: Doc[]) => Doc[]): Promise<void> {
  const current = await task(peer, id);
  const items = structuredClone((current[field] as Doc[]) ?? []);
  await peer.store.collection('tasks').updateOne({ _id: id }, { $set: { [field]: edit(items) } });
}

const patchLine = (lineId: string, patch: Doc) => (items: Doc[]) =>
  items.map((item) => (item._id === lineId ? { ...item, ...patch } : item));

async function conflicts(peer: Peer): Promise<Doc[]> {
  return peer.inner.collection('activities').find({ action: 'sync_conflict' });
}

const ids = (items: unknown) => (items as Doc[]).map((i) => i._id);

async function hubAndTwo(options: { derived?: boolean; legacy?: Array<'a' | 'b' | 'hub'> } = {}) {
  const c = clock();
  const legacy = new Set(options.legacy ?? []);
  const hub = await makePeer('hub', { role: 'hub', now: c.now, derived: options.derived, keyedArrays: !legacy.has('hub') });
  const a = await makePeer('a', { now: c.now, derived: options.derived, keyedArrays: !legacy.has('a') });
  const b = await makePeer('b', { now: c.now, derived: options.derived, keyedArrays: !legacy.has('b') });
  return { c, hub, a, b };
}

/** Each device syncs with the hub, twice round, so both have everything. */
async function syncAll(hub: Peer, ...devices: Peer[]): Promise<number> {
  let found = 0;
  for (let pass = 0; pass < 2; pass++) {
    for (const d of devices) found += (await d.engine.syncWith(link(d, hub))).conflicts;
  }
  return found;
}

async function seedList(a: Peer, hub: Peer, b: Peer, extra: Doc = {}): Promise<string> {
  const created = await a.store.collection('tasks').create({
    userId: USER,
    title: 'Groceries',
    kind: 'shopping',
    materials: [line('m1', 'Milk'), line('m2', 'Eggs'), line('m3', 'Bread')],
    steps: [
      { _id: 's1', text: 'Make list', done: false },
      { _id: 's2', text: 'Go to store', done: false },
    ],
    ...extra,
  });
  await syncAll(hub, a, b);
  return String(created._id);
}

async function assertConverged(...peers: Peer[]): Promise<void> {
  const [first, ...rest] = peers;
  const expected = await snapshot(first!);
  for (const peer of rest) assert.deepEqual(await snapshot(peer), expected, `${peer.name} differs from ${first!.name}`);
}

describe('keyed arrays: two devices and a hub, offline then sync', () => {
  it('checking off different items keeps both, with no conflict', async () => {
    const { c, hub, a, b } = await hubAndTwo({ derived: true });
    const id = await seedList(a, hub, b);

    c.advance();
    await editArray(a, id, 'materials', patchLine('m1', { status: 'purchased' }));
    c.advance();
    await editArray(b, id, 'materials', patchLine('m2', { status: 'purchased' }));

    const found = await syncAll(hub, a, b);
    assert.equal(found, 0);
    for (const peer of [hub, a, b]) {
      const doc = await task(peer, id);
      const status = Object.fromEntries((doc.materials as Doc[]).map((m) => [m._id, m.status]));
      assert.deepEqual(status, { m1: 'purchased', m2: 'purchased', m3: undefined }, peer.name);
      assert.deepEqual(ids(doc.materials), ['m1', 'm2', 'm3'], peer.name);
      // Shopping progress is recomputed from the merged items on every peer.
      assert.equal(doc.percentComplete, shoppingPercent(doc.materials as Doc[]), peer.name);
      assert.equal(doc.percentComplete, 67, peer.name);
    }
    assert.equal((await conflicts(hub)).length, 0);
    await assertConverged(hub, a, b);
  });

  it('the same item changed on both sides: later wins, the loser is a sync_conflict', async () => {
    const { c, hub, a, b } = await hubAndTwo();
    const id = await seedList(a, hub, b);

    c.advance();
    await editArray(a, id, 'materials', patchLine('m1', { status: 'skipped' }));
    c.advance();
    await editArray(b, id, 'materials', patchLine('m1', { status: 'purchased' }));

    await syncAll(hub, a, b);
    for (const peer of [hub, a, b]) {
      const m1 = (await task(peer, id)).materials as Doc[];
      assert.equal(m1.find((m) => m._id === 'm1')!.status, 'purchased', peer.name);
    }
    for (const peer of [hub, a, b]) {
      const logged = await conflicts(peer);
      assert.equal(logged.length, 1, peer.name);
      const details = logged[0]!.details as Doc;
      assert.equal(details.field, 'materials.m1.status');
      assert.equal((details.kept as Doc).value, 'purchased');
      assert.equal((details.discarded as Doc).value, 'skipped');
    }
    await assertConverged(hub, a, b);
  });

  it('different sub-fields of the same item both survive', async () => {
    const { c, hub, a, b } = await hubAndTwo();
    const id = await seedList(a, hub, b);

    c.advance();
    await editArray(a, id, 'materials', patchLine('m2', { status: 'purchased', actualUnitPrice: 4.5 }));
    c.advance();
    await editArray(b, id, 'materials', patchLine('m2', { quantity: 12, note: 'free range' }));

    assert.equal(await syncAll(hub, a, b), 0);
    for (const peer of [hub, a, b]) {
      const m2 = ((await task(peer, id)).materials as Doc[]).find((m) => m._id === 'm2')!;
      assert.equal(m2.status, 'purchased');
      assert.equal(m2.actualUnitPrice, 4.5);
      assert.equal(m2.quantity, 12);
      assert.equal(m2.note, 'free range');
    }
    assert.equal((await conflicts(hub)).length, 0);
    await assertConverged(hub, a, b);
  });

  it('add vs add: both new items survive, in the same order everywhere', async () => {
    const { c, hub, a, b } = await hubAndTwo();
    const id = await seedList(a, hub, b);

    c.advance();
    await editArray(a, id, 'materials', (items) => [...items, line('ma', 'Apples')]);
    c.advance();
    await editArray(b, id, 'materials', (items) => [...items, line('mb', 'Butter')]);

    assert.equal(await syncAll(hub, a, b), 0);
    for (const peer of [hub, a, b]) {
      // Concurrent appends are ordered by when they were added.
      assert.deepEqual(ids((await task(peer, id)).materials), ['m1', 'm2', 'm3', 'ma', 'mb'], peer.name);
    }
    await assertConverged(hub, a, b);
  });

  it('delete vs edit: the item stays deleted (delete wins), without a conflict', async () => {
    const { c, hub, a, b } = await hubAndTwo();
    const id = await seedList(a, hub, b);

    c.advance();
    await editArray(a, id, 'materials', (items) => items.filter((m) => m._id !== 'm3'));
    c.advance();
    // The edit is later, and still loses.
    await editArray(b, id, 'materials', patchLine('m3', { status: 'purchased', quantity: 2 }));
    await editArray(b, id, 'materials', patchLine('m1', { note: 'semi-skimmed' }));

    assert.equal(await syncAll(hub, a, b), 0);
    for (const peer of [hub, a, b]) {
      const materials = (await task(peer, id)).materials as Doc[];
      assert.deepEqual(ids(materials), ['m1', 'm2'], peer.name);
      assert.equal(materials[0]!.note, 'semi-skimmed', peer.name);
    }
    assert.equal((await conflicts(hub)).length, 0);
    await assertConverged(hub, a, b);
  });

  it('a reorder on one side and an append on the other converge', async () => {
    const { c, hub, a, b } = await hubAndTwo();
    const id = await seedList(a, hub, b);

    c.advance();
    await editArray(a, id, 'materials', (items) => [items[2]!, items[0]!, items[1]!]);
    c.advance();
    await editArray(b, id, 'materials', (items) => [...items, line('mb', 'Butter')]);

    await syncAll(hub, a, b);
    for (const peer of [hub, a, b]) {
      assert.deepEqual(ids((await task(peer, id)).materials), ['m3', 'm1', 'm2', 'mb'], peer.name);
    }
    await assertConverged(hub, a, b);
  });

  it('steps merge per element too', async () => {
    const { c, hub, a, b } = await hubAndTwo();
    const id = await seedList(a, hub, b);

    c.advance();
    await editArray(a, id, 'steps', patchLine('s1', { done: true }));
    c.advance();
    await editArray(b, id, 'steps', (steps) => [...patchLine('s2', { text: 'Go to the market' })(steps), { _id: 's3', text: 'Unpack', done: false }]);

    assert.equal(await syncAll(hub, a, b), 0);
    for (const peer of [hub, a, b]) {
      assert.deepEqual(
        (await task(peer, id)).steps,
        [
          { _id: 's1', text: 'Make list', done: true },
          { _id: 's2', text: 'Go to the market', done: false },
          { _id: 's3', text: 'Unpack', done: false },
        ],
        peer.name
      );
    }
    // Same step, same field: one conflict, later wins.
    c.advance();
    await editArray(a, id, 'steps', patchLine('s3', { text: 'Unpack bags' }));
    c.advance();
    await editArray(b, id, 'steps', patchLine('s3', { text: 'Put away' }));
    await syncAll(hub, a, b);
    for (const peer of [hub, a, b]) {
      assert.equal(((await task(peer, id)).steps as Doc[])[2]!.text, 'Put away');
      const logged = await conflicts(peer);
      assert.equal(logged.length, 1);
      assert.equal((logged[0]!.details as Doc).field, 'steps.s3.text');
    }
    await assertConverged(hub, a, b);
  });

  it('other fields of the task still merge at field level beside the arrays', async () => {
    const { c, hub, a, b } = await hubAndTwo();
    const id = await seedList(a, hub, b);
    c.advance();
    await a.store.collection('tasks').updateOne({ _id: id }, { $set: { title: 'Weekly shop' } });
    await editArray(a, id, 'materials', patchLine('m1', { status: 'on_hand' }));
    c.advance();
    await editArray(b, id, 'materials', patchLine('m3', { status: 'purchased' }));
    assert.equal(await syncAll(hub, a, b), 0);
    const doc = await task(b, id);
    assert.equal(doc.title, 'Weekly shop');
    assert.deepEqual((doc.materials as Doc[]).map((m) => m.status), ['on_hand', undefined, 'purchased']);
    await assertConverged(hub, a, b);
  });

  it('project rollups are recomputed after an element merge', async () => {
    const { c, hub, a, b } = await hubAndTwo({ derived: true });
    const project = await a.store.collection('projects').create({ userId: USER, name: 'Roof' });
    const projectId = String(project._id);
    const id = await seedList(a, hub, b, { kind: 'standard', projectId, projectIds: [projectId] });

    c.advance();
    await editArray(a, id, 'materials', patchLine('m1', { status: 'purchased', actualUnitPrice: 10 }));
    c.advance();
    await editArray(b, id, 'materials', patchLine('m2', { status: 'purchased', actualUnitPrice: 20 }));
    await syncAll(hub, a, b);

    for (const peer of [hub, a, b]) {
      const rollup = (await peer.inner.collection('projects').findById(projectId))!.trackingRollup as Doc;
      assert.equal(rollup.materialsSpent, 30, peer.name);
      assert.equal(rollup.materialsRemaining, 5, peer.name);
    }
  });

  it('re-applying the same document is a no-op', async () => {
    const { c, hub, a, b } = await hubAndTwo();
    const id = await seedList(a, hub, b);
    c.advance();
    await editArray(a, id, 'materials', patchLine('m1', { status: 'purchased' }));
    await a.engine.capture();

    const wire = (await a.engine.service().pull({ from: 'x', cursor: 0, limit: 100 })).docs.find((d) => d.id === id)!;
    assert.ok(wire.fields.materials!.e, 'element stamps travel with the array');
    const first = await hub.engine.applyRemote(wire, 'a');
    assert.equal(first.applied, true);
    const seq = hub.meta.seq;
    const again = await hub.engine.applyRemote(structuredClone(wire), 'a');
    assert.equal(again.applied, false);
    assert.equal(hub.meta.seq, seq);
    // And a stale copy of an older state changes nothing either.
    await syncAll(hub, a, b);
    const before = structuredClone(await task(b, id));
    await b.engine.applyRemote(structuredClone(wire), 'a');
    assert.deepEqual(await task(b, id), before);
  });

  it('a merge that equals neither side settles in one more exchange (no ping-pong)', async () => {
    const { c, hub, a, b } = await hubAndTwo();
    const id = await seedList(a, hub, b);
    c.advance();
    await editArray(a, id, 'materials', patchLine('m1', { status: 'purchased' }));
    c.advance();
    await editArray(b, id, 'materials', patchLine('m2', { status: 'purchased' }));
    const passes = await settle([hub, a, b]);
    assert.ok(passes <= 3, `settled in ${passes} passes`);
    await assertConverged(hub, a, b);
  });
});

describe('keyed arrays: compatibility with peers from before per-element merge', () => {
  it('a legacy device still syncs: a descendant whole-array write is diffed per element', async () => {
    const { c, hub, a, b } = await hubAndTwo({ legacy: ['b'] });
    const id = await seedList(a, hub, b);

    // Legacy b checks off m1 having seen everything; a concurrently checks off m3.
    c.advance();
    await editArray(b, id, 'materials', patchLine('m1', { status: 'purchased' }));
    c.advance();
    await editArray(a, id, 'materials', patchLine('m3', { status: 'purchased' }));
    await b.engine.syncWith(link(b, hub)); // hub diffs b's array against its elements
    await a.engine.syncWith(link(a, hub)); // a's element edit merges with it
    await syncAll(hub, a, b);

    for (const peer of [hub, a, b]) {
      const statuses = ((await task(peer, id)).materials as Doc[]).map((m) => m.status);
      assert.deepEqual(statuses, ['purchased', undefined, 'purchased'], peer.name);
    }
    assert.equal((await conflicts(hub)).length, 0);
    await assertConverged(hub, a, b);
  });

  it('a legacy write concurrent with an element edit falls back to whole-array LWW and logs the loser', async () => {
    const { c, hub, a, b } = await hubAndTwo({ legacy: ['b'] });
    const id = await seedList(a, hub, b);

    c.advance();
    await editArray(a, id, 'materials', patchLine('m3', { status: 'purchased' }));
    await a.engine.syncWith(link(a, hub));
    c.advance();
    // b has not seen a's change: concurrent, and b's whole array is later.
    await editArray(b, id, 'materials', patchLine('m1', { status: 'purchased' }));
    await syncAll(hub, a, b);

    for (const peer of [hub, a, b]) {
      const statuses = ((await task(peer, id)).materials as Doc[]).map((m) => m.status);
      assert.deepEqual(statuses, ['purchased', undefined, undefined], peer.name);
    }
    const logged = await conflicts(hub);
    assert.equal(logged.length, 1);
    assert.equal((logged[0]!.details as Doc).field, 'materials');
    await assertConverged(hub, a, b);
  });

  it('a legacy peer sees a new stamp for a merged value, so it never keeps a stale list', async () => {
    const { c, hub, a, b } = await hubAndTwo({ legacy: ['b'] });
    const d = await makePeer('d', { now: c.now });
    const id = await seedList(a, hub, b);
    await d.engine.syncWith(link(d, hub));

    c.advance();
    await editArray(a, id, 'materials', patchLine('m1', { status: 'purchased' }));
    c.advance();
    await editArray(d, id, 'materials', patchLine('m2', { status: 'purchased' }));
    // b (legacy) takes d's list (the later stamp); then the hub merges a's earlier,
    // concurrent edit into it. The merged list must not keep d's stamp, or b, which
    // compares only that stamp, would think it already has it.
    await d.engine.syncWith(link(d, hub));
    await b.engine.syncWith(link(b, hub));
    await a.engine.syncWith(link(a, hub));
    await b.engine.syncWith(link(b, hub));

    const statuses = ((await task(b, id)).materials as Doc[]).map((m) => m.status);
    assert.deepEqual(statuses, ['purchased', 'purchased', undefined]);
    await syncAll(hub, a, b, d);
    await assertConverged(hub, a, b, d);
  });

  it('a legacy hub still relays sequential edits (it treats the arrays as whole values)', async () => {
    const { c, hub, a, b } = await hubAndTwo({ legacy: ['hub'] });
    const id = await seedList(a, hub, b);
    c.advance();
    await editArray(a, id, 'materials', patchLine('m1', { status: 'purchased' }));
    await syncAll(hub, a, b);
    c.advance();
    await editArray(b, id, 'materials', patchLine('m2', { status: 'purchased' }));
    await syncAll(hub, a, b);
    for (const peer of [hub, a, b]) {
      assert.deepEqual(((await task(peer, id)).materials as Doc[]).map((m) => m.status), ['purchased', 'purchased', undefined]);
    }
    await assertConverged(hub, a, b);
  });

  it('sync records persisted before per-element merge load and are upgraded', async () => {
    const c = clock();
    // Two peers on the old engine, synced, then persisted.
    const hub = await makePeer('hub', { role: 'hub', now: c.now, keyedArrays: false });
    const a = await makePeer('a', { now: c.now, keyedArrays: false });
    const b = await makePeer('b', { now: c.now, keyedArrays: false });
    const id = await seedList(a, hub, b);
    const hubRec = hub.meta.get(recKey('tasks', id))!;
    assert.equal(hubRec.fields.materials!.el, undefined, 'old records have no element stamps');

    // Restart all three on the new engine from their JSON snapshots.
    const upgrade = async (peer: Peer, role: 'hub' | 'device'): Promise<Peer> => {
      const meta = MemoryMetaStore.restore(JSON.parse(JSON.stringify(peer.meta.snapshot())));
      const store = new SyncDataStore(peer.inner, meta, c.now);
      const engine = new SyncEngine({ store, meta, role, now: c.now, derived: createDefaultDerived() });
      await engine.init();
      return { ...peer, meta, store, engine };
    };
    const hub2 = await upgrade(hub, 'hub');
    const a2 = await upgrade(a, 'device');
    const b2 = await upgrade(b, 'device');
    const upgraded = hub2.meta.get(recKey('tasks', id))!.fields.materials!;
    assert.ok(upgraded.el?.m1, 'records gain element stamps on load');
    assert.equal(upgraded.el!.m1!.f.description!.t, upgraded.t, 'at the field\'s own stamp, not a new one');
    assert.equal(hub2.meta.get(recKey('tasks', id))!.seq, hubRec.seq, 'upgrading is not a change');

    c.advance();
    await editArray(a2, id, 'materials', patchLine('m1', { status: 'purchased' }));
    c.advance();
    await editArray(b2, id, 'materials', patchLine('m2', { status: 'purchased' }));
    assert.equal(await syncAll(hub2, a2, b2), 0);
    for (const peer of [hub2, a2, b2]) {
      assert.deepEqual(((await task(peer, id)).materials as Doc[]).map((m) => m.status), ['purchased', 'purchased', undefined]);
    }
  });

  it('arrays that are not keyed (no string _id) stay atomic', async () => {
    const { c, hub, a, b } = await hubAndTwo();
    const created = await a.store.collection('tasks').create({ userId: USER, title: 't', steps: [{ text: 'x', done: false }] });
    const id = String(created._id);
    await syncAll(hub, a, b);
    const rec = hub.meta.get(recKey('tasks', id))!;
    const steps = (await task(hub, id)).steps as Doc[];
    // The memory store gives sub-documents ids; if it did not, the field would have no element records.
    if (typeof steps[0]?._id === 'string') assert.ok(rec.fields.steps!.el);
    else assert.equal(rec.fields.steps!.el, undefined);
    c.advance();
    await editArray(a, id, 'steps', (s) => [{ ...s[0]!, done: true }]);
    await syncAll(hub, a, b);
    assert.equal(((await task(b, id)).steps as Doc[])[0]!.done, true);
  });
});

describe('keyed arrays: randomized convergence', () => {
  it('three devices with random offline item edits converge to one list', async () => {
    let seed = 7;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    for (let round = 0; round < 6; round++) {
      const c = clock();
      const hub = await makePeer('hub', { role: 'hub', now: c.now, derived: true });
      const devices = await Promise.all(['a', 'b', 'd'].map((n) => makePeer(n, { now: c.now, derived: true })));
      const id = await seedList(devices[0]!, hub, devices[1]!);
      await syncAll(hub, ...devices);
      let next = 0;
      for (let step = 0; step < 30; step++) {
        const peer = devices[rand(devices.length)]!;
        c.advance(rand(3) * 500);
        const op = rand(6);
        await editArray(peer, id, 'materials', (items) => {
          if (items.length === 0 || op === 0) return [...items, line(`n${round}-${next++}`, 'new')];
          const i = rand(items.length);
          if (op === 1) return items.filter((_, k) => k !== i);
          if (op === 2) return [items[i]!, ...items.filter((_, k) => k !== i)];
          if (op === 3) return items.map((m, k) => (k === i ? { ...m, status: ['needed', 'purchased', 'skipped'][rand(3)] } : m));
          if (op === 4) return items.map((m, k) => (k === i ? { ...m, quantity: rand(9) + 1 } : m));
          return items.map((m, k) => {
            if (k !== i) return m;
            const { note: _drop, ...rest } = m;
            return rand(2) ? { ...rest, note: `n${step}` } : rest;
          });
        });
        if (rand(4) === 0) await peer.engine.syncWith(link(peer, hub));
      }
      await settle([hub, ...devices]);
      await assertConverged(hub, ...devices);
      // The merged record and the stored value agree: nothing left to capture.
      for (const peer of [hub, ...devices]) assert.equal(await peer.engine.capture(), 0, peer.name);
    }
  });
});

describe('keyed arrays: pure merge', () => {
  it('a record without element stamps against one with them falls back to the field rule', () => {
    const local = {
      coll: 'tasks' as const, id: 't', scope: 'u:u1', seq: 1, src: null, ut: 0,
      fields: { materials: { t: '000000000000010-000000-a', c: 1, h: 1 } },
      vv: { a: 1 },
    };
    const out = mergeRecords(local, {
      coll: 'tasks', id: 't', scope: 'u:u1', vv: { a: 1, b: 1 },
      fields: { materials: { v: [{ _id: 'm1', description: 'x' }], t: '000000000000020-000000-b', c: 1 } },
    });
    assert.deepEqual(out.takeRemote, ['materials']);
    assert.ok(out.fields.materials!.el?.m1, 'taking the remote array gives it element stamps');
  });
});
