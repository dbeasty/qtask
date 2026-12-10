/**
 * Per-element merge cost on list-heavy tasks (shopping plan Phase 8a). Not part of
 * `npm test`. Compares the default engine with `keyedArrays: false` (pre-8a behaviour).
 *
 *   node --expose-gc --import tsx tests/perf/keyedPerf.ts [--tasks=1000] [--items=20]
 */

import { makePeer, link, type Peer } from '../helpers/syncHarness.ts';
import type { Doc } from '../../src/data/types.ts';

const args = new Map(process.argv.slice(2).map((a) => a.replace(/^--/, '').split('=') as [string, string]));
const TASKS = Number(args.get('tasks') ?? 1000);
const ITEMS = Number(args.get('items') ?? 20);

function list(prefix: string): Doc[] {
  return Array.from({ length: ITEMS }, (_, i) => ({
    _id: `${prefix}-${i}`,
    description: `Item ${i} of ${prefix}`,
    quantity: 1 + (i % 4),
    unitPrice: 2.5 * (i % 7),
    unit: 'pcs',
    category: ['Produce', 'Dairy', 'Bakery'][i % 3],
  }));
}

const metaBytes = (p: Peer) => JSON.stringify(p.meta.snapshot()).length;

async function run(keyedArrays: boolean) {
  let now = 1_700_000_000_000;
  const clock = () => now;
  const hub = await makePeer('hub', { role: 'hub', now: clock, keyedArrays });
  const a = await makePeer('a', { now: clock, keyedArrays });
  const b = await makePeer('b', { now: clock, keyedArrays });
  const ids: string[] = [];
  for (let i = 0; i < TASKS; i++) {
    const t = await a.store.collection('tasks').create({ userId: 'u', title: `List ${i}`, kind: 'shopping', materials: list(`t${i}`) });
    ids.push(String(t._id));
  }
  let start = performance.now();
  await a.engine.syncWith(link(a, hub));
  const initialPush = performance.now() - start;
  start = performance.now();
  await b.engine.syncWith(link(b, hub));
  const initialPull = performance.now() - start;

  // Both devices check off a different item on every list, offline.
  now += 1000;
  for (const [peer, item] of [[a, 1], [b, 2]] as const) {
    for (const id of ids) {
      const doc = (await peer.inner.collection('tasks').findById(id))!;
      const materials = (doc.materials as Doc[]).map((m, k) => (k === item ? { ...m, status: 'purchased' } : m));
      await peer.store.collection('tasks').updateOne({ _id: id }, { $set: { materials } });
    }
    now += 1000;
  }
  start = performance.now();
  await a.engine.capture();
  const capture = performance.now() - start;
  await b.engine.capture();
  await a.engine.syncWith(link(a, hub));
  start = performance.now();
  const merged = await b.engine.syncWith(link(b, hub));
  const mergeRound = performance.now() - start;
  await a.engine.syncWith(link(a, hub));
  let both = 0;
  for (const id of ids) {
    const doc = (await a.inner.collection('tasks').findById(id))!;
    const m = doc.materials as Doc[];
    if (m[1]!.status === 'purchased' && m[2]!.status === 'purchased') both += 1;
  }
  return {
    initialPush: initialPush.toFixed(0) + ' ms',
    initialPull: initialPull.toFixed(0) + ' ms',
    captureEdits: capture.toFixed(1) + ' ms',
    concurrentMergeRound: mergeRound.toFixed(0) + ' ms',
    conflictsLogged: merged.conflicts,
    listsKeepingBothCheckoffs: `${both}/${TASKS}`,
    hubMetaJson: (metaBytes(hub) / 1024 / 1024).toFixed(2) + ' MB',
    deviceMetaJson: (metaBytes(a) / 1024 / 1024).toFixed(2) + ' MB',
  };
}

console.log(`${TASKS} shopping tasks x ${ITEMS} items, one device pushes, one pulls, then both check off a different item on every list`);
console.table({ 'per element (8a)': await run(true), 'atomic (pre-8a)': await run(false) });
