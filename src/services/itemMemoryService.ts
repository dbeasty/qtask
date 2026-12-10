/**
 * Per-user item memory (docs/Shopping_Plan.md §7, Phase 7): the last price, store, category and
 * unit the user gave an item, used to prefill those fields the next time the same item (by
 * normalised description) is added — from quick add, the agent or the per-item POST.
 *
 * Learned from what the user does: adding or editing a line with those fields, and finishing a
 * trip (the price actually paid and the store it was bought at win over estimates).
 */

import { collection } from '../data/index.js';
import type { ItemMemoryDoc } from '../data/documents.js';
import { itemKeyOf } from '../types/store.js';
import type { MaterialLineInput } from '../types/task.js';

function memoryDocs() {
  return collection<ItemMemoryDoc>('itemMemories');
}

export interface ItemFacts {
  description: string;
  unit?: string | null;
  unitPrice?: number | null;
  store?: string | null;
  category?: string | null;
  boughtAt?: Date;
}

function textOrUndefined(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** Fields filled from memory, and which ones (for the client to show "from last time"). */
export interface Prefill {
  input: MaterialLineInput;
  filled: Array<'unit' | 'unitPrice' | 'store' | 'category'>;
}

/**
 * Fills the fields an add left out from what the user last did with the item. A field the
 * caller sent (even `null`, "no store") is never overridden; a price of 0 counts as left out.
 */
export function applyMemory(input: MaterialLineInput, memory: ItemMemoryDoc | null): Prefill {
  if (!memory) return { input, filled: [] };
  const next = { ...input } as MaterialLineInput & Record<string, unknown>;
  const filled: Prefill['filled'] = [];
  if (next.unit === undefined && memory.unit) {
    next.unit = memory.unit;
    filled.push('unit');
  }
  if ((next.unitPrice === undefined || next.unitPrice === 0) && Number(memory.unitPrice) > 0) {
    next.unitPrice = Number(memory.unitPrice);
    filled.push('unitPrice');
  }
  if (next.store === undefined && memory.store) {
    next.store = memory.store;
    filled.push('store');
  }
  if (next.category === undefined && memory.category) {
    next.category = memory.category;
    filled.push('category');
  }
  return { input: next, filled };
}

export class ItemMemoryService {
  async get(userId: string, description: string): Promise<ItemMemoryDoc | null> {
    const itemKey = itemKeyOf(description);
    if (!itemKey) return null;
    return memoryDocs().findOne({ userId, itemKey });
  }

  async many(userId: string, descriptions: readonly string[]): Promise<Map<string, ItemMemoryDoc>> {
    const keys = [...new Set(descriptions.map(itemKeyOf).filter(Boolean))];
    if (keys.length === 0) return new Map();
    const docs = await memoryDocs().find({ userId, itemKey: { $in: keys } });
    return new Map(docs.map((doc) => [doc.itemKey, doc]));
  }

  async prefill(userId: string, input: MaterialLineInput): Promise<Prefill> {
    return applyMemory(input, await this.get(userId, input.description ?? ''));
  }

  /**
   * Remembers the facts given (fields left out keep what was remembered). `null` forgets a
   * field: the user cleared it on purpose.
   */
  async remember(userId: string, facts: ItemFacts): Promise<void> {
    const description = textOrUndefined(facts.description);
    if (!description) return;
    const itemKey = itemKeyOf(description);
    const set: Record<string, unknown> = { description };
    const unset: Record<string, ''> = {};
    for (const key of ['unit', 'store', 'category'] as const) {
      const value = facts[key];
      if (value === null) unset[key] = '';
      else if (textOrUndefined(value)) set[key] = textOrUndefined(value);
    }
    if (facts.unitPrice !== undefined && facts.unitPrice !== null && Number(facts.unitPrice) > 0) {
      set.unitPrice = Number(facts.unitPrice);
    }
    if (facts.boughtAt) set.lastBoughtAt = facts.boughtAt;
    try {
      const update: Record<string, unknown> = { $set: set };
      if (Object.keys(unset).length > 0) update.$unset = unset;
      await memoryDocs().updateOne({ userId, itemKey }, update, { upsert: true });
    } catch (err) {
      // Memory is a convenience; it must never fail the change it learns from.
      console.error('Could not update item memory:', err);
    }
  }

  async dismissSuggestion(userId: string, description: string, at: Date = new Date()): Promise<void> {
    const itemKey = itemKeyOf(description);
    if (!itemKey) return;
    await memoryDocs().updateOne(
      { userId, itemKey },
      { $set: { suggestionDismissedAt: at }, $setOnInsert: { description: description.trim() } },
      { upsert: true }
    );
  }
}

export const itemMemoryService = new ItemMemoryService();
