/**
 * A shopping list's "usual items" (docs/Shopping_Plan.md §7, Phase 7), stored on the task as
 * `staples` and re-added with one tap.
 */

import { Types } from 'mongoose';
import { itemKeyOf } from '../types/store.js';
import { MATERIAL_TEXT_LIMITS } from './materialLine.js';

export interface StapleInput {
  _id?: string;
  description: string;
  quantity?: number;
  unit?: string | null;
  category?: string | null;
  store?: string | null;
}

export interface SerializedStaple {
  _id: string;
  description: string;
  quantity: number;
  unit?: string;
  category?: string;
  store?: string;
}

/** A list keeps at most this many usual items. */
export const MAX_STAPLES = 200;

function text(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim().replace(/\s+/g, ' ');
  return trimmed ? trimmed.slice(0, max) : undefined;
}

/** Cleans staples for storage: blank ones dropped, duplicates (by description) merged, ids kept. */
export function normalizeStaples(input: readonly StapleInput[]): Array<Record<string, unknown>> {
  const seen = new Set<string>();
  const out: Array<Record<string, unknown>> = [];
  for (const staple of input) {
    const description = text(staple.description, MATERIAL_TEXT_LIMITS.description);
    if (!description) continue;
    const key = itemKeyOf(description);
    if (seen.has(key)) continue;
    seen.add(key);
    const quantity = Number(staple.quantity);
    const doc: Record<string, unknown> = {
      _id: staple._id && Types.ObjectId.isValid(staple._id) ? new Types.ObjectId(staple._id) : new Types.ObjectId(),
      description,
      quantity: Number.isFinite(quantity) && quantity > 0 ? quantity : 1,
    };
    const unit = text(staple.unit, MATERIAL_TEXT_LIMITS.unit);
    if (unit) doc.unit = unit;
    const category = text(staple.category, MATERIAL_TEXT_LIMITS.category);
    if (category) doc.category = category;
    const store = text(staple.store, MATERIAL_TEXT_LIMITS.store);
    if (store) doc.store = store;
    out.push(doc);
    if (out.length >= MAX_STAPLES) break;
  }
  return out;
}

export function serializeStaples(stored: unknown): SerializedStaple[] {
  if (!Array.isArray(stored)) return [];
  return stored
    .filter((staple): staple is Record<string, unknown> => Boolean(staple) && typeof staple === 'object')
    .map((staple) => {
      const out: SerializedStaple = {
        _id: String(staple._id),
        description: String(staple.description ?? ''),
        quantity: Number(staple.quantity) > 0 ? Number(staple.quantity) : 1,
      };
      for (const key of ['unit', 'category', 'store'] as const) {
        if (typeof staple[key] === 'string' && staple[key]) out[key] = staple[key] as string;
      }
      return out;
    })
    .filter((staple) => staple.description);
}
