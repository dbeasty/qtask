/**
 * Field-level three-way merge of a local sync record with an incoming one.
 *
 * The "base" of the three-way merge is not a stored snapshot: each field's stamp
 * carries a dot `(node, counter)`, and each document a version vector. A side's
 * edit is *newer than the other's knowledge* exactly when its dot is not covered by
 * the other side's vector. So for a field present on both sides:
 *
 *   - identical stamp                      -> same write, nothing to do
 *   - remote dot already in local vv       -> remote is a stale ancestor, keep local
 *   - local dot already in remote vv       -> local is an ancestor, take remote
 *   - neither                              -> concurrent edits of the same field:
 *                                             a real conflict
 *
 * The *winner* is always the greater HLC stamp, whether or not it was a conflict.
 * Because the stamp order is total and an edit that saw another always carries the
 * greater stamp, this is the same as "descendant wins, concurrent resolved by later
 * updatedAt", and it makes the merge commutative, associative and idempotent: the
 * merged state is the per-field maximum, so any order of exchange converges.
 *
 * A tombstone is the maximum of both tombstones and kills the whole document: delete
 * wins over a concurrent edit regardless of which is later, because the alternative
 * rebuilds a document from only the fields written since. An id that has been deleted
 * stays deleted (application ids are never reused).
 *
 * Keyed arrays (`materials`, `steps`; see `keyed.ts`) are merged one level down, per
 * element and sub-field, by the same rule. Against a peer that sends such an array as
 * one value (it predates per-element merge), a write that descends from ours is
 * diffed against our elements; a concurrent one falls back to the whole-field rule.
 */

import { hashEncoded } from './codec.js';
import { stampNode, stampWall } from './clock.js';
import { isKeyedArray, mergeKeyed, remoteKeyed, type KeyedMerge } from './keyed.js';
import type { DocRec, FieldRec } from './meta.js';
import type { WireDoc, WireField } from './types.js';

export interface FieldConflict {
  /** Top-level field, or `array.<elementId>.<subField>` for an element conflict. */
  field: string;
  /** Set for an element conflict inside a keyed array. */
  element?: { array: string; id: string; sub: string };
  /** Which side's value survived. */
  winner: 'local' | 'remote';
  localT: string;
  remoteT: string;
}

export interface MergeOutcome {
  fields: Record<string, FieldRec>;
  vv: Record<string, number>;
  del?: { t: string; c: number };
  /** Fields whose value (or removal) must be copied from the incoming document. */
  takeRemote: string[];
  /** Local fields killed by a tombstone and to be dropped from the stored document. */
  dropLocal: string[];
  /** The merged document is deleted. */
  deleted: boolean;
  /** The merged record differs from the local one. */
  changed: boolean;
  /** The merged record is exactly the incoming one (so nothing needs echoing back). */
  equalsRemote: boolean;
  conflicts: FieldConflict[];
  /**
   * Keyed arrays in `takeRemote` whose stored value must be *built* from both sides
   * (`keyed.buildKeyed`) rather than copied from the incoming document. `mixed`: the
   * result equals neither side, so the receiver mints a new field stamp for it.
   */
  arrays: Record<string, Pick<KeyedMerge, 'pick' | 'order' | 'mixed'>>;
}

function seen(vv: Record<string, number>, t: string, c: number): boolean {
  return (vv[stampNode(t)] ?? 0) >= c;
}

/** Stamps minted when pre-existing data was first tracked sit at wall time zero. */
function isBaseline(t: string): boolean {
  return stampWall(t) === 0;
}

function remoteHash(field: WireField): number {
  return field.x ? 0 : hashEncoded(field.v);
}

/** The incoming field as a record; a keyed array carries its element records. */
function taken(r: WireField, keyed: boolean, prior?: FieldRec): FieldRec {
  const base: FieldRec = r.x ? { t: r.t, c: r.c, h: 0, x: 1 } : { t: r.t, c: r.c, h: hashEncoded(r.v) };
  if (!keyed) return base;
  const k = remoteKeyed(r, prior?.el);
  return k ? { ...base, el: k.el, ...(k.o ? { o: k.o } : {}) } : base;
}

export interface MergeOptions {
  /** Merge keyed arrays per element (default). `false` models a peer from before Phase 8a. */
  keyedArrays?: boolean;
}

export function mergeRecords(local: DocRec | undefined, remote: WireDoc, options: MergeOptions = {}): MergeOutcome {
  const localFields = local?.fields ?? {};
  const localVv = local?.vv ?? {};
  const localDel = local?.del;

  let del = localDel;
  if (remote.del && (!del || remote.del.t > del.t)) del = remote.del;

  const fields: Record<string, FieldRec> = {};
  const takeRemote: string[] = [];
  const dropLocal: string[] = [];
  const conflicts: FieldConflict[] = [];

  const arrays: MergeOutcome['arrays'] = {};
  /** Keyed arrays whose merged state is not exactly the remote one. */
  let notRemote: Set<string> | undefined;
  const keyedOn = options.keyedArrays !== false;

  for (const [name, r] of Object.entries(remote.fields)) {
    const l = localFields[name];
    if (!l) {
      takeRemote.push(name);
      fields[name] = taken(r, keyedOn && isKeyedArray(remote.coll, name));
      continue;
    }
    if (l.el && !l.x && !r.x && keyedOn && isKeyedArray(remote.coll, name)) {
      const rk = remoteKeyed(r, r.e ? undefined : l.el);
      if (rk) {
        const fromOld = !r.e;
        // An older peer's array is one write at `r.t`: stale, a descendant of ours
        // (diffed against our elements by `remoteKeyed`), or concurrent (whole-field rule).
        if (fromOld && (l.t === r.t || seen(localVv, r.t, r.c))) {
          fields[name] = l;
          if (l.t !== r.t) (notRemote ??= new Set()).add(name);
          continue;
        }
        const concurrentOld =
          fromOld && !isBaseline(l.t) && !isBaseline(r.t) && !seen(remote.vv, l.t, l.c);
        if (concurrentOld && l.t > r.t) {
          if (remoteHash(r) !== l.h) conflicts.push({ field: name, winner: 'local', localT: l.t, remoteT: r.t });
          fields[name] = l;
          (notRemote ??= new Set()).add(name);
          continue;
        }
        const km = mergeKeyed(name, l as FieldRec & { el: NonNullable<FieldRec['el']> }, { t: r.t, c: r.c, ...rk }, localVv, remote.vv);
        fields[name] = km.field;
        if (!km.equalsRemote) (notRemote ??= new Set()).add(name);
        if (concurrentOld) {
          if (remoteHash(r) !== l.h) conflicts.push({ field: name, winner: 'remote', localT: l.t, remoteT: r.t });
        } else {
          for (const ec of km.conflicts) {
            conflicts.push({
              field: ec.field,
              element: { array: ec.array, id: ec.id, sub: ec.sub },
              winner: ec.winner,
              localT: ec.localT,
              remoteT: ec.remoteT,
            });
          }
        }
        if (km.remoteTaken) {
          takeRemote.push(name);
          arrays[name] = { pick: km.pick, order: km.order, mixed: km.mixed };
        }
        continue;
      }
    }
    if (l.t === r.t) {
      fields[name] = l;
      continue;
    }
    const remoteWins = r.t > l.t;
    // A baseline stamp (data that predates tracking) is not an edit, so losing to one
    // or beating one is never a conflict.
    if (!isBaseline(l.t) && !isBaseline(r.t) && !seen(localVv, r.t, r.c) && !seen(remote.vv, l.t, l.c)) {
      const rh = remoteHash(r);
      const lh = l.x ? 0 : l.h;
      if (rh !== lh || Boolean(l.x) !== Boolean(r.x)) {
        conflicts.push({
          field: name,
          winner: remoteWins ? 'remote' : 'local',
          localT: l.t,
          remoteT: r.t,
        });
      }
    }
    if (remoteWins) {
      takeRemote.push(name);
      fields[name] = taken(r, keyedOn && isKeyedArray(remote.coll, name), l);
    } else {
      fields[name] = l;
    }
  }
  for (const [name, l] of Object.entries(localFields)) {
    if (!(name in fields)) fields[name] = l;
  }

  if (del) {
    // Delete wins: a tombstone kills every field, however late a concurrent edit was
    // stamped. Letting a later edit "resurrect" would rebuild the document from only
    // the fields written since, a task with a description and no title.
    for (const name of Object.keys(fields)) {
      if (name in localFields) dropLocal.push(name);
      delete fields[name];
    }
    takeRemote.length = 0;
    conflicts.length = 0;
    for (const name of Object.keys(arrays)) delete arrays[name];
  }

  const vv: Record<string, number> = { ...localVv };
  for (const [node, counter] of Object.entries(remote.vv)) {
    if ((vv[node] ?? 0) < counter) vv[node] = counter;
  }

  const live = Object.keys(fields).length > 0;
  const deleted = !live;

  const localLive = local ? Object.keys(local.fields).length > 0 : false;
  const delChanged = (del?.t ?? '') !== (localDel?.t ?? '');
  const vvChanged = Object.keys(vv).some((node) => (localVv[node] ?? 0) !== vv[node]);
  const changed =
    !local || takeRemote.length > 0 || dropLocal.length > 0 || delChanged || vvChanged || localLive !== live;

  const remoteNames = Object.keys(remote.fields);
  const mergedNames = Object.keys(fields);
  let equalsRemote =
    mergedNames.length === remoteNames.length &&
    (del?.t ?? '') === (remote.del?.t ?? '') &&
    Object.keys(vv).length === Object.keys(remote.vv).length &&
    Object.entries(vv).every(([node, counter]) => remote.vv[node] === counter);
  if (equalsRemote) {
    for (const name of mergedNames) {
      if (remote.fields[name]?.t !== fields[name]!.t || (notRemote !== undefined && notRemote.has(name)) || (name in arrays && arrays[name]!.mixed)) {
        equalsRemote = false;
        break;
      }
    }
  }

  return { fields, vv, del, takeRemote, dropLocal, deleted, changed, equalsRemote, conflicts, arrays };
}
