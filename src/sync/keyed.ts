/**
 * Per-element merge of keyed arrays (shopping plan Phase 8, §4).
 *
 * A *keyed array* is a top-level array field whose elements are sub-documents with a
 * string `_id` (a task's `materials` and `steps`). Instead of one stamp for the whole
 * array, its sync record carries, beside the data and never inside it:
 *
 *   - `el[_id]`: per element, one stamp per sub-field (`f`), the stamp that added the
 *     element (`a`), and a tombstone (`d`) once it was removed;
 *   - `o`: the order register: the id sequence last written by a reorder (LWW).
 *
 * Element stamps are ordinary dots of the document's counter, so the document's
 * version vector decides "seen" for them exactly as it does for top-level fields, and
 * the merge is the same three-way rule one level down: different elements, or
 * different sub-fields of one element, both survive; the same sub-field changed on
 * both sides is a conflict won by the later stamp; an element deleted on one side
 * stays deleted (delete wins, as for documents). The merged order is a pure function
 * of the merged record (`orderOf`), so every peer writes the same array.
 *
 * The field-level stamp `{t, c}` is kept as well: it is what a peer that predates this
 * module compares (it treats the array as one value). It is the later of the two
 * sides' field stamps, and a receiver whose merge produced a value neither side had
 * mints a fresh one, so an older peer always sees a new stamp for a new value.
 */

import { stampNode, stampWall } from './clock.js';
import { hashEncoded } from './codec.js';
import type { FieldRec } from './meta.js';
import type { ReplicatedCollection, WireElem, WireField, WireOrder } from './types.js';

/** Element record inside a keyed array's `FieldRec.el`. */
export interface ElemRec {
  /** Stamp of the write that added the element (orders concurrent appends). */
  a: string;
  /** Sub-field stamps (`_id` excluded). Empty once deleted. */
  f: Record<string, FieldRec>;
  /** Element tombstone. */
  d?: { t: string; c: number };
}

export interface OrderRec {
  t: string;
  c: number;
  ids: string[];
}

const KEYED: Partial<Record<ReplicatedCollection, ReadonlySet<string>>> = {
  tasks: new Set(['materials', 'steps']),
};

/** Whether `coll.field` is merged per element. Subtask-nested arrays are not (they sit inside `subtasks`). */
export function isKeyedArray(coll: ReplicatedCollection, field: string): boolean {
  return KEYED[coll]?.has(field) ?? false;
}

type Encoded = Record<string, unknown>;

/**
 * Elements of an encoded keyed-array value by id, in array order, or `null` when the
 * value is not one (not an array, an element without a string `_id`, duplicate ids):
 * such a value is merged as one atomic value, as before.
 */
export function elementsOf(value: unknown): Map<string, Encoded> | null {
  if (!Array.isArray(value)) return null;
  const out = new Map<string, Encoded>();
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const id = (item as Encoded)._id;
    if (typeof id !== 'string' || !id || out.has(id)) return null;
    out.set(id, item as Encoded);
  }
  return out;
}

function subHashes(element: Encoded): Map<string, number> {
  const out = new Map<string, number>();
  for (const [name, v] of Object.entries(element)) {
    if (name === '_id' || v === undefined) continue;
    out.set(name, hashEncoded(v));
  }
  return out;
}

function live(rec: ElemRec | undefined): rec is ElemRec {
  return !!rec && !rec.d;
}

/** The array's id sequence: the order register's ids that are live, then concurrent additions by (added, id). */
export function orderOf(el: Record<string, ElemRec>, o: OrderRec | undefined): string[] {
  const out: string[] = [];
  const placed = new Set<string>();
  for (const id of o?.ids ?? []) {
    if (placed.has(id) || !live(el[id])) continue;
    placed.add(id);
    out.push(id);
  }
  const rest = Object.keys(el).filter((id) => !placed.has(id) && live(el[id]));
  rest.sort((x, y) => (el[x]!.a < el[y]!.a ? -1 : el[x]!.a > el[y]!.a ? 1 : x < y ? -1 : x > y ? 1 : 0));
  return out.concat(rest);
}

function sameIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, i) => id === b[i]);
}

/**
 * Element records for a value written as a whole at `{t, c}` (a baseline, an old
 * record being upgraded, or an atomic write from an older peer). Elements whose
 * sub-field hashes match `prior` keep the prior stamps; the rest get `{t, c}`; live
 * prior elements the value no longer holds get a tombstone at `{t, c}`.
 */
export function wholeWrite(
  elements: Map<string, Encoded>,
  t: string,
  c: number,
  prior?: Record<string, ElemRec>
): { el: Record<string, ElemRec>; o?: OrderRec } {
  const el: Record<string, ElemRec> = {};
  for (const [id, element] of elements) {
    const before = prior?.[id];
    if (before?.d) {
      // Delete wins: an id that was removed stays removed.
      el[id] = before;
      continue;
    }
    const f: Record<string, FieldRec> = {};
    for (const [name, h] of subHashes(element)) {
      const old = before?.f[name];
      f[name] = old && !old.x && old.h === h ? old : { t, c, h };
    }
    if (before) {
      for (const [name, old] of Object.entries(before.f)) {
        if (!(name in f)) f[name] = old.x ? old : { t, c, h: 0, x: 1 };
      }
    }
    el[id] = { a: before?.a ?? t, f };
  }
  for (const [id, before] of Object.entries(prior ?? {})) {
    if (id in el) continue;
    el[id] = before.d ? before : { a: before.a, f: {}, d: { t, c } };
  }
  const ids = [...elements.keys()].filter((id) => live(el[id]));
  // An empty order says nothing `orderOf` would not; leaving it out keeps the records
  // of the many tasks with no steps or materials small.
  return ids.length > 0 ? { el, o: { t, c, ids } } : { el };
}

/**
 * Capture: the local value of a keyed array changed. Stamps only what differs from the
 * record: changed or removed sub-fields, new elements, removed elements, and the order
 * register when the new sequence is not what `orderOf` already gives (an append or a
 * removal never is a reorder). Returns null when the value is not a keyed array.
 */
export function captureKeyed(prev: FieldRec | undefined, value: unknown, h: number, t: string, c: number): FieldRec | null {
  const elements = elementsOf(value);
  if (!elements) return null;
  if (!prev || prev.x || !prev.el) {
    // No element history (a new field, or a record from before per-element merge): the
    // whole value is this write.
    const { el, o } = wholeWrite(elements, t, c);
    return { t, c, h, el, ...(o ? { o } : {}) };
  }
  const el: Record<string, ElemRec> = { ...prev.el };
  for (const [id, element] of elements) {
    const before = prev.el[id];
    if (before?.d) continue; // delete wins, see wholeWrite
    const hashes = subHashes(element);
    if (!before) {
      const f: Record<string, FieldRec> = {};
      for (const [name, sh] of hashes) f[name] = { t, c, h: sh };
      el[id] = { a: t, f };
      continue;
    }
    let f: Record<string, FieldRec> | undefined;
    for (const [name, sh] of hashes) {
      const old = before.f[name];
      if (old && !old.x && old.h === sh) continue;
      f ??= { ...before.f };
      f[name] = { t, c, h: sh };
    }
    for (const [name, old] of Object.entries(before.f)) {
      if (old.x || hashes.has(name)) continue;
      f ??= { ...before.f };
      f[name] = { t, c, h: 0, x: 1 };
    }
    if (f) el[id] = { a: before.a, f };
  }
  for (const [id, before] of Object.entries(prev.el)) {
    if (before.d || elements.has(id)) continue;
    el[id] = { a: before.a, f: {}, d: { t, c } };
  }
  const ids = [...elements.keys()].filter((id) => live(el[id]));
  const o = sameIds(ids, orderOf(el, prev.o)) ? prev.o : ids.length > 0 ? { t, c, ids } : undefined;
  return { t, c, h, el, ...(o ? { o } : {}) };
}

/** Upgrades a record written before per-element merge, without minting a stamp. */
export function enrichKeyed(rec: FieldRec, value: unknown): void {
  if (rec.x || rec.el) return;
  const elements = elementsOf(value);
  if (!elements) return;
  const { el, o } = wholeWrite(elements, rec.t, rec.c);
  rec.el = el;
  if (o) rec.o = o;
}

// --- wire ---------------------------------------------------------------------------

export function elemsToWire(rec: FieldRec): { e?: Record<string, WireElem>; o?: WireOrder } {
  if (!rec.el) return {};
  const e: Record<string, WireElem> = {};
  for (const [id, item] of Object.entries(rec.el)) {
    const f: WireElem['f'] = {};
    for (const [name, s] of Object.entries(item.f)) f[name] = s.x ? { t: s.t, c: s.c, x: 1 } : { t: s.t, c: s.c };
    e[id] = { a: item.a, f, ...(item.d ? { d: item.d } : {}) };
  }
  return { e, ...(rec.o ? { o: rec.o } : {}) };
}

/** Element records of an incoming field with `e`, hashes taken from its value. */
function remoteElems(field: WireField, elements: Map<string, Encoded>): Record<string, ElemRec> | null {
  if (!field.e) return null;
  const out: Record<string, ElemRec> = {};
  for (const [id, item] of Object.entries(field.e)) {
    if (item.d) {
      out[id] = { a: item.a, f: {}, d: item.d };
      continue;
    }
    const element = elements.get(id);
    if (!element) return null; // inconsistent: a live element missing from the value
    const f: Record<string, FieldRec> = {};
    for (const [name, s] of Object.entries(item.f)) {
      f[name] = s.x ? { t: s.t, c: s.c, h: 0, x: 1 } : { t: s.t, c: s.c, h: hashEncoded(element[name]) };
    }
    out[id] = { a: item.a, f };
  }
  for (const id of elements.keys()) if (!out[id]) return null;
  return out;
}

/** The incoming field as element records: its own, or (older peer) synthesised from its value. */
export function remoteKeyed(field: WireField, prior?: Record<string, ElemRec>): { el: Record<string, ElemRec>; o?: OrderRec } | null {
  if (field.x) return null;
  const elements = elementsOf(field.v);
  if (!elements) return null;
  const own = remoteElems(field, elements);
  if (own) return { el: own, o: field.o };
  return wholeWrite(elements, field.t, field.c, prior);
}

// --- merge --------------------------------------------------------------------------

export interface ElementConflict {
  /** `materials.<id>.<sub>` */
  field: string;
  array: string;
  id: string;
  sub: string;
  winner: 'local' | 'remote';
  localT: string;
  remoteT: string;
}

export interface KeyedMerge {
  field: FieldRec;
  /** Something of the remote side was taken (an element change or the field stamp). */
  remoteTaken: boolean;
  /** The merged state is not the one its field stamp names: the receiver mints a new field stamp. */
  mixed: boolean;
  /** Merged state equals the remote side's (element stamps, tombstones and order). */
  equalsRemote: boolean;
  conflicts: ElementConflict[];
  /** Per live element, the side each sub-field's value comes from. */
  pick: Record<string, Record<string, 'l' | 'r'>>;
  /** Merged id sequence. */
  order: string[];
}

function seen(vv: Record<string, number>, t: string, c: number): boolean {
  return (vv[stampNode(t)] ?? 0) >= c;
}

const isBaseline = (t: string): boolean => stampWall(t) === 0;

const later = <T extends { t: string }>(a: T | undefined, b: T | undefined): T | undefined =>
  !a ? b : !b ? a : b.t > a.t ? b : a;

/**
 * Merges a keyed array present on both sides with element records on both sides.
 * Commutative per component (each is the maximum stamp), so peers converge whatever
 * the order of exchange.
 */
export function mergeKeyed(
  name: string,
  local: FieldRec & { el: Record<string, ElemRec> },
  remote: { t: string; c: number; el: Record<string, ElemRec>; o?: OrderRec },
  localVv: Record<string, number>,
  remoteVv: Record<string, number>
): KeyedMerge {
  const el: Record<string, ElemRec> = {};
  const conflicts: ElementConflict[] = [];
  const pick: KeyedMerge['pick'] = {};
  let remoteTaken = false;
  let localAhead = false;

  const ids = new Set([...Object.keys(local.el), ...Object.keys(remote.el)]);
  for (const id of ids) {
    const l = local.el[id];
    const r = remote.el[id];
    if (!r) {
      el[id] = l!;
      localAhead = true;
      if (live(l)) pick[id] = Object.fromEntries(Object.keys(l.f).map((s) => [s, 'l' as const]));
      continue;
    }
    if (!l) {
      el[id] = r;
      remoteTaken = true;
      if (live(r)) pick[id] = Object.fromEntries(Object.keys(r.f).map((s) => [s, 'r' as const]));
      continue;
    }
    const a = l.a <= r.a ? l.a : r.a;
    const d = later(l.d, r.d);
    if (d) {
      // Delete wins over a concurrent edit of the element, as for whole documents.
      el[id] = { a, f: {}, d };
      if (d !== l.d && (!l.d || d.t !== l.d.t)) remoteTaken = true;
      if (!r.d || (l.d && l.d.t > r.d.t)) localAhead = true;
      continue;
    }
    const f: Record<string, FieldRec> = {};
    const sides: Record<string, 'l' | 'r'> = {};
    for (const sub of new Set([...Object.keys(l.f), ...Object.keys(r.f)])) {
      const ls = l.f[sub];
      const rs = r.f[sub];
      if (!rs) {
        f[sub] = ls!;
        sides[sub] = 'l';
        localAhead = true;
        continue;
      }
      if (!ls) {
        f[sub] = rs;
        sides[sub] = 'r';
        remoteTaken = true;
        continue;
      }
      if (ls.t === rs.t) {
        f[sub] = ls;
        sides[sub] = 'l';
        continue;
      }
      const remoteWins = rs.t > ls.t;
      if (
        !isBaseline(ls.t) &&
        !isBaseline(rs.t) &&
        !seen(localVv, rs.t, rs.c) &&
        !seen(remoteVv, ls.t, ls.c) &&
        ((ls.x ? 0 : ls.h) !== (rs.x ? 0 : rs.h) || Boolean(ls.x) !== Boolean(rs.x))
      ) {
        conflicts.push({
          field: `${name}.${id}.${sub}`,
          array: name,
          id,
          sub,
          winner: remoteWins ? 'remote' : 'local',
          localT: ls.t,
          remoteT: rs.t,
        });
      }
      if (remoteWins) {
        f[sub] = rs;
        sides[sub] = 'r';
        remoteTaken = true;
      } else {
        f[sub] = ls;
        sides[sub] = 'l';
        localAhead = true;
      }
    }
    el[id] = { a, f };
    if (a !== l.a) remoteTaken = true;
    if (a !== r.a) localAhead = true;
    pick[id] = Object.fromEntries(Object.entries(sides).filter(([s]) => !f[s]!.x));
  }

  let o = local.o;
  if (remote.o && (!o || remote.o.t > o.t)) {
    o = remote.o;
    remoteTaken = true;
  } else if (o && (!remote.o || o.t > remote.o.t)) {
    localAhead = true;
  }

  // The field stamp kept is the later one. An older peer compares only that stamp, so
  // it must name exactly one state: when the merged state is not the state that stamp
  // was written with, the receiver mints a new one (`mixed`).
  const fieldRemote = remote.t > local.t;
  const top = fieldRemote ? { t: remote.t, c: remote.c } : { t: local.t, c: local.c };
  const mixed = fieldRemote ? localAhead : local.t === remote.t ? localAhead && remoteTaken : remoteTaken;
  return {
    field: { t: top.t, c: top.c, h: local.h, el, ...(o ? { o } : {}) },
    remoteTaken: remoteTaken || fieldRemote,
    mixed,
    equalsRemote: !localAhead && !mixed && (fieldRemote || local.t === remote.t),
    conflicts,
    pick,
    order: orderOf(el, o),
  };
}

/**
 * The merged array value (encoded), from the merge plan and both sides' values. A
 * value a side should hold but does not (a record ahead of its store after a crash)
 * is taken from the other side when it has it, and otherwise left out.
 */
export function buildKeyed(plan: Pick<KeyedMerge, 'pick' | 'order'>, localValue: unknown, remoteValue: unknown): Encoded[] {
  const locals = elementsOf(localValue) ?? new Map<string, Encoded>();
  const remotes = elementsOf(remoteValue) ?? new Map<string, Encoded>();
  const out: Encoded[] = [];
  for (const id of plan.order) {
    const element: Encoded = { _id: id };
    const l = locals.get(id);
    const r = remotes.get(id);
    for (const [sub, side] of Object.entries(plan.pick[id] ?? {})) {
      const first = side === 'r' ? r : l;
      const second = side === 'r' ? l : r;
      const v = first && sub in first ? first[sub] : second?.[sub];
      if (v !== undefined) element[sub] = v;
    }
    out.push(element);
  }
  return out;
}

/** Sub-field value of an element in an encoded array, for conflict records. */
export function elementValue(value: unknown, id: string, sub: string): unknown {
  return elementsOf(value)?.get(id)?.[sub];
}
