/**
 * Material lines double as shopping items (docs/Shopping_Plan.md §3.1). This module owns the
 * shape of a stored line: normalising client input, keeping fields an input left out, applying
 * a per-item patch, and the money/progress arithmetic over a list of lines.
 */

import { Types } from 'mongoose';
import { HttpError } from './httpError.js';
import {
  ITEM_STATUSES,
  type ItemStatus,
  type MaterialLine,
  type MaterialLineInput,
  type MaterialLinePatch,
} from '../types/task.js';

export const MATERIAL_TEXT_LIMITS = {
  description: 500,
  unit: 32,
  category: 64,
  store: 120,
  note: 1000,
  url: 2048,
} as const;

/** A line as it is written to the store (ids still ObjectIds, dates still Dates). */
export interface StoredMaterialLine {
  _id?: Types.ObjectId;
  description: string;
  quantity: number;
  unitPrice: number;
  unit?: string;
  actualUnitPrice?: number;
  category?: string;
  store?: string;
  status?: ItemStatus;
  purchasedAt?: Date;
  purchasedBy?: string;
  addedBy?: string;
  assigneeId?: string;
  note?: string;
  url?: string;
}

const OPTIONAL_FIELDS = [
  'unit',
  'actualUnitPrice',
  'category',
  'store',
  'status',
  'purchasedAt',
  'purchasedBy',
  'addedBy',
  'assigneeId',
  'note',
  'url',
] as const;
type OptionalField = (typeof OPTIONAL_FIELDS)[number];

function nonNegative(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function text(value: unknown, max: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  const trimmed = String(value).trim().slice(0, max);
  return trimmed.length > 0 ? trimmed : undefined;
}

function safeUrl(value: unknown): string | undefined {
  const raw = text(value, MATERIAL_TEXT_LIMITS.url);
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.toString() : undefined;
  } catch {
    return undefined;
  }
}

function toDate(value: unknown): Date | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? undefined : date;
}

export function isItemStatus(value: unknown): value is ItemStatus {
  return typeof value === 'string' && (ITEM_STATUSES as readonly string[]).includes(value);
}

/** Normalises one optional field; `undefined` means "absent / cleared". */
function normalizeOptional(field: OptionalField, value: unknown): unknown {
  switch (field) {
    case 'unit':
      return text(value, MATERIAL_TEXT_LIMITS.unit);
    case 'category':
      return text(value, MATERIAL_TEXT_LIMITS.category);
    case 'store':
      return text(value, MATERIAL_TEXT_LIMITS.store);
    case 'note':
      return text(value, MATERIAL_TEXT_LIMITS.note);
    case 'url':
      return safeUrl(value);
    case 'actualUnitPrice': {
      if (value === undefined || value === null) return undefined;
      const n = Number(value);
      return Number.isFinite(n) && n >= 0 ? n : undefined;
    }
    case 'status':
      return isItemStatus(value) && value !== 'needed' ? value : undefined;
    case 'purchasedAt':
      return toDate(value);
    case 'purchasedBy':
    case 'addedBy':
    case 'assigneeId':
      return text(value, 64);
  }
}

function toObjectId(id: unknown): Types.ObjectId | undefined {
  if (id instanceof Types.ObjectId) return id;
  if (typeof id === 'string' && Types.ObjectId.isValid(id)) return new Types.ObjectId(id);
  return undefined;
}

/** Keeps purchase bookkeeping consistent with the status. */
function reconcilePurchase(line: StoredMaterialLine): StoredMaterialLine {
  if (line.status !== 'purchased') {
    delete line.purchasedAt;
    delete line.purchasedBy;
  }
  return line;
}

function compact(line: StoredMaterialLine): StoredMaterialLine {
  for (const field of OPTIONAL_FIELDS) {
    if (line[field] === undefined) delete line[field];
  }
  if (line._id === undefined) delete line._id;
  return line;
}

/**
 * Normalises a whole-list input. A line whose `_id` matches an existing line keeps that line's
 * optional fields wherever the input omits them (`undefined`); `null` clears a field.
 */
export function normalizeMaterialsInput(
  materials: MaterialLineInput[] | undefined,
  existing: ReadonlyArray<Record<string, unknown>> = []
): StoredMaterialLine[] {
  if (!materials) return [];
  const existingById = new Map(existing.map((line) => [String(line._id), line]));
  return materials
    .map((input) => {
      const _id = toObjectId(input._id);
      const previous = _id ? existingById.get(String(_id)) : undefined;
      const line: StoredMaterialLine = {
        _id,
        description: text(input.description, MATERIAL_TEXT_LIMITS.description) ?? '',
        quantity: nonNegative(input.quantity),
        unitPrice: nonNegative(input.unitPrice),
      };
      for (const field of OPTIONAL_FIELDS) {
        const provided = (input as unknown as Record<string, unknown>)[field];
        const value = provided === undefined && previous ? previous[field] : provided;
        (line as unknown as Record<string, unknown>)[field] = normalizeOptional(field, value);
      }
      return compact(reconcilePurchase(line));
    })
    .filter((line) => line.description.length > 0);
}

/**
 * Applies a per-item patch in place. Marking a line purchased stamps who and when (unless the
 * patch gives a time); moving it off purchased clears both.
 */
export function applyMaterialPatch(
  line: Record<string, unknown>,
  patch: MaterialLinePatch,
  userId: string,
  now: Date = new Date()
): Record<string, unknown> {
  const wasPurchased = line.status === 'purchased';
  if (patch.description !== undefined) {
    const description = text(patch.description, MATERIAL_TEXT_LIMITS.description);
    if (!description) throw new HttpError(400, 'description cannot be empty');
    line.description = description;
  }
  if (patch.quantity !== undefined) line.quantity = nonNegative(patch.quantity);
  if (patch.unitPrice !== undefined) line.unitPrice = nonNegative(patch.unitPrice);
  for (const field of OPTIONAL_FIELDS) {
    if (field === 'purchasedBy' || field === 'addedBy') continue;
    const provided = (patch as Record<string, unknown>)[field];
    if (provided === undefined) continue;
    const value = normalizeOptional(field, provided);
    if (value === undefined) delete line[field];
    else line[field] = value;
  }
  if (line.status === 'purchased') {
    if (!wasPurchased) {
      line.purchasedBy = userId;
      if (patch.purchasedAt === undefined || patch.purchasedAt === null) line.purchasedAt = now;
    }
  } else {
    delete line.purchasedAt;
    delete line.purchasedBy;
  }
  return line;
}

/** Builds a new stored line from a create request. */
export function newMaterialLine(input: MaterialLineInput, userId: string, now: Date = new Date()): StoredMaterialLine {
  const [line] = normalizeMaterialsInput([{ ...input, _id: undefined }]);
  if (!line) throw new HttpError(400, 'description is required');
  line._id = new Types.ObjectId();
  line.addedBy = userId;
  if (line.status === 'purchased') {
    line.purchasedBy = userId;
    line.purchasedAt = line.purchasedAt ?? now;
  }
  return line;
}

/**
 * Fields an executor (who may only work the list, not change it) is allowed to patch.
 * `assigneeId` is here only for claiming: see `assigneeChangeNeedsEditor`.
 */
export const EXECUTOR_MATERIAL_FIELDS: ReadonlySet<string> = new Set([
  'status',
  'actualUnitPrice',
  'purchasedAt',
  'assigneeId',
]);

/**
 * Whether changing a line's assignee is an editor action. Claiming an unclaimed line for
 * yourself ("I'll get it") and letting go of your own claim are working the list, like checking
 * it off, so an executor may do them. Handing a line to someone else, or taking it from them,
 * divides the work and is an editor's call.
 */
export function assigneeChangeNeedsEditor(
  current: unknown,
  next: string | null | undefined,
  userId: string
): boolean {
  if (next === undefined) return false;
  const holder = typeof current === 'string' && current ? current : undefined;
  const target = typeof next === 'string' && next.trim() ? next.trim() : undefined;
  if (target === holder) return false;
  if (holder !== undefined && holder !== userId) return true;
  return target !== undefined && target !== userId;
}

export function lineStatus(line: { status?: unknown }): ItemStatus {
  return isItemStatus(line.status) ? line.status : 'needed';
}

/** A line no longer needs buying. */
export function isLineSatisfied(line: { status?: unknown }): boolean {
  return lineStatus(line) !== 'needed';
}

function num(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

export interface MaterialCostSplit {
  materialsSpent: number;
  materialsRemaining: number;
  materialsTotal: number;
  /** Needed and purchased lines at the estimate. */
  materialsEstimate: number;
}

/**
 * Money over a list: purchased lines at their actual price (estimate if none), needed lines at
 * the estimate, on-hand and skipped lines at nothing. Lines from before shopping existed have
 * no status, so they are `needed` and cost exactly what they always did.
 */
export function materialCostSplit(materials: ReadonlyArray<Partial<MaterialLine>> | undefined): MaterialCostSplit {
  let materialsSpent = 0;
  let materialsRemaining = 0;
  let materialsEstimate = 0;
  for (const line of materials ?? []) {
    const quantity = num(line.quantity);
    const status = lineStatus(line);
    if (status === 'purchased' || status === 'needed') materialsEstimate += quantity * num(line.unitPrice);
    if (status === 'purchased') {
      const price = line.actualUnitPrice !== undefined && line.actualUnitPrice !== null
        ? num(line.actualUnitPrice)
        : num(line.unitPrice);
      materialsSpent += quantity * price;
    } else if (status === 'needed') {
      materialsRemaining += quantity * num(line.unitPrice);
    }
  }
  return {
    materialsSpent,
    materialsRemaining,
    materialsTotal: materialsSpent + materialsRemaining,
    materialsEstimate,
  };
}

/** Percent of lines satisfied, or null when there are no lines. */
export function shoppingPercent(materials: ReadonlyArray<{ status?: unknown }> | undefined): number | null {
  const lines = materials ?? [];
  if (lines.length === 0) return null;
  const satisfied = lines.filter(isLineSatisfied).length;
  return Math.round((satisfied / lines.length) * 100);
}

export function serializeMaterialLine(line: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {
    _id: String(line._id),
    description: String(line.description ?? ''),
    quantity: Number(line.quantity ?? 0),
    unitPrice: Number(line.unitPrice ?? 0),
  };
  for (const field of OPTIONAL_FIELDS) {
    const value = line[field];
    if (value === undefined || value === null) continue;
    out[field] = value instanceof Date ? value.toISOString() : field === 'actualUnitPrice' ? Number(value) : value;
  }
  return out;
}

/**
 * Lower-cased, single-spaced description (+ unit), for matching the same item across tasks and
 * trips. Must stay in step with `normalizeItemKey` in shared/src/shopping.ts (the server cannot
 * import shared/).
 */
export function normalizeItemKey(description: string, unit?: string | null): string {
  const base = description.trim().toLowerCase().replace(/\s+/g, ' ');
  return unit && unit.trim() ? `${base}|${unit.trim().toLowerCase()}` : base;
}

export interface ShoppingTripItem {
  lineId: string;
  description: string;
  quantity: number;
  unit?: string;
  unitPrice: number;
  actualUnitPrice?: number;
  /** quantity × (actual price, else estimate). */
  lineTotal: number;
  category?: string;
  store?: string;
  purchasedAt?: string;
  purchasedBy?: string;
}

export interface ShoppingTripSummary {
  /** Store the trip was at: given, else the one store every bought line names, else null. */
  store: string | null;
  /** What was paid (actual price where entered, estimate otherwise). */
  total: number;
  /** The same lines at the estimate. */
  estimate: number;
  items: ShoppingTripItem[];
  skipped: Array<{ lineId: string; description: string }>;
  /** Bought line ids in the order they were checked off (by purchasedAt). */
  checkOffOrder: string[];
  /** Everyone who checked something off on this trip. */
  buyers: string[];
  finishedBy: string;
  finishedAt: string;
}

function isoDate(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/** Builds the `shopping_trip` activity record for the bought and skipped lines of a list. */
export function summarizeShoppingTrip(
  lines: ReadonlyArray<Record<string, unknown>>,
  userId: string,
  store?: string | null,
  now: Date = new Date()
): ShoppingTripSummary {
  const items: ShoppingTripItem[] = [];
  const skipped: Array<{ lineId: string; description: string }> = [];
  let total = 0;
  let estimate = 0;
  for (const line of lines) {
    const status = lineStatus(line);
    if (status === 'skipped') {
      skipped.push({ lineId: String(line._id), description: String(line.description ?? '') });
      continue;
    }
    if (status !== 'purchased') continue;
    const quantity = num(line.quantity);
    const unitPrice = num(line.unitPrice);
    const actual =
      line.actualUnitPrice !== undefined && line.actualUnitPrice !== null ? num(line.actualUnitPrice) : undefined;
    const lineTotal = quantity * (actual ?? unitPrice);
    total += lineTotal;
    estimate += quantity * unitPrice;
    const item: ShoppingTripItem = {
      lineId: String(line._id),
      description: String(line.description ?? ''),
      quantity,
      unitPrice,
      lineTotal,
    };
    if (typeof line.unit === 'string') item.unit = line.unit;
    if (actual !== undefined) item.actualUnitPrice = actual;
    if (typeof line.category === 'string') item.category = line.category;
    if (typeof line.store === 'string') item.store = line.store;
    const purchasedAt = isoDate(line.purchasedAt);
    if (purchasedAt) item.purchasedAt = purchasedAt;
    if (typeof line.purchasedBy === 'string') item.purchasedBy = line.purchasedBy;
    items.push(item);
  }

  const checkOffOrder = items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => {
      const at = a.item.purchasedAt ?? '';
      const bt = b.item.purchasedAt ?? '';
      if (at !== bt) return at < bt ? -1 : 1;
      return a.index - b.index;
    })
    .map(({ item }) => item.lineId);

  const givenStore = text(store, MATERIAL_TEXT_LIMITS.store);
  const lineStores = new Set(items.map((item) => item.store).filter((s): s is string => Boolean(s)));
  const tripStore = givenStore ?? (lineStores.size === 1 ? [...lineStores][0]! : null);

  return {
    store: tripStore,
    total: Math.round(total * 100) / 100,
    estimate: Math.round(estimate * 100) / 100,
    items,
    skipped,
    checkOffOrder,
    buyers: [...new Set(items.map((item) => item.purchasedBy).filter((id): id is string => Boolean(id)))],
    finishedBy: userId,
    finishedAt: now.toISOString(),
  };
}
