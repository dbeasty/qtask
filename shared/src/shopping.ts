/**
 * Client-side shopping helpers shared by web, mobile and (via its own copy of the rules) the
 * agent: the forgiving quick-add parser and small list arithmetic. See docs/Shopping_Plan.md.
 */

import type { ItemStatus, MaterialLine, Project } from './types';

export interface ParsedShoppingItem {
  description: string;
  quantity: number;
  unit?: string;
}

/** Units the parser recognises, mapped to the spelling we store. */
const UNIT_ALIASES: Record<string, string> = {
  pc: 'pcs', pcs: 'pcs', piece: 'pcs', pieces: 'pcs', ea: 'pcs', each: 'pcs',
  g: 'g', gram: 'g', grams: 'g',
  kg: 'kg', kgs: 'kg', kilo: 'kg', kilos: 'kg',
  lb: 'lb', lbs: 'lb', pound: 'lb', pounds: 'lb',
  oz: 'oz', ounce: 'oz', ounces: 'oz',
  ml: 'ml', l: 'l', liter: 'l', liters: 'l', litre: 'l', litres: 'l',
  gal: 'gal', gallon: 'gal', gallons: 'gal',
  pack: 'pack', packs: 'pack', pk: 'pack',
  box: 'box', boxes: 'box',
  bag: 'bag', bags: 'bag',
  bottle: 'bottle', bottles: 'bottle',
  can: 'can', cans: 'can',
  jar: 'jar', jars: 'jar',
  dozen: 'dozen', doz: 'dozen',
  bundle: 'bundle', bundles: 'bundle',
  roll: 'roll', rolls: 'roll',
  sheet: 'sheet', sheets: 'sheet',
  ft: 'ft', feet: 'ft', foot: 'ft',
  m: 'm', meter: 'm', meters: 'm', metre: 'm', metres: 'm',
  sqft: 'sq ft', 'sq ft': 'sq ft',
};

function normalizeUnit(raw: string): string | undefined {
  return UNIT_ALIASES[raw.toLowerCase().replace(/\.$/, '')];
}

function parseNumber(raw: string): number | undefined {
  const fraction = /^(\d+)\/(\d+)$/.exec(raw);
  if (fraction) {
    const denominator = Number(fraction[2]);
    return denominator > 0 ? Number(fraction[1]) / denominator : undefined;
  }
  const n = Number(raw.replace(',', '.'));
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

const NUMBER = String.raw`(\d+\/\d+|\d+(?:[.,]\d+)?)`;

/**
 * Parses one quick-add entry. Understands a leading amount with an optional unit
 * ("2 kg apples", "2kg apples", "3 x eggs", "1/2 lb ham"), a trailing multiplier
 * ("milk x2", "milk ×2", "milk *2") and plain text ("eggs" = 1). Returns null for blank input.
 */
export function parseShoppingItem(input: string): ParsedShoppingItem | null {
  const text = input.trim().replace(/^[-*•]\s+/, '').replace(/\s+/g, ' ');
  if (!text) return null;

  const trailing = new RegExp(String.raw`^(.*?)\s*[x×*]\s*${NUMBER}$`, 'i').exec(text);
  if (trailing && trailing[1]) {
    const quantity = parseNumber(trailing[2]!);
    if (quantity !== undefined) return { description: trailing[1].trim(), quantity };
  }

  const leading = new RegExp(String.raw`^${NUMBER}\s*([a-z]+\.?(?: ft)?)?\s*(?:x\s+|of\s+)?(.*)$`, 'i').exec(text);
  if (leading) {
    const quantity = parseNumber(leading[1]!);
    const unitWord = leading[2];
    let rest = (leading[3] ?? '').trim();
    let unit: string | undefined;
    if (unitWord) {
      unit = normalizeUnit(unitWord);
      if (!unit && unitWord.toLowerCase() !== 'x') rest = `${unitWord} ${rest}`.trim();
    }
    if (quantity !== undefined && rest) {
      return unit ? { description: rest, quantity, unit } : { description: rest, quantity };
    }
  }

  return { description: text, quantity: 1 };
}

/**
 * Splits pasted or typed text into entries: one per line, and within a line on commas or
 * semicolons. Decimal commas inside a number ("1,5 kg") are kept.
 */
export function parseShoppingList(input: string): ParsedShoppingItem[] {
  return input
    .split(/\r?\n/)
    .flatMap((line) => line.split(/;|,(?!\d)/))
    .map(parseShoppingItem)
    .filter((item): item is ParsedShoppingItem => item !== null);
}

export function itemStatus(line: Pick<MaterialLine, 'status'>): ItemStatus {
  return line.status ?? 'needed';
}

/** Bought, already on hand, or skipped: nothing left to buy. */
export function isItemSatisfied(line: Pick<MaterialLine, 'status'>): boolean {
  return itemStatus(line) !== 'needed';
}

/** Lower-cased, single-spaced, for matching the same item across tasks and trips. */
export function normalizeItemKey(description: string, unit?: string): string {
  const base = description.trim().toLowerCase().replace(/\s+/g, ' ');
  return unit ? `${base}|${unit.trim().toLowerCase()}` : base;
}

export interface ShoppingTotals {
  /** Lines bought, at actual price where known. */
  spent: number;
  /** Lines still needed, at the estimate. */
  remaining: number;
  /** Lines bought, at the estimate (to compare against `spent`). */
  spentEstimate: number;
  satisfied: number;
  total: number;
}

export function shoppingTotals(lines: ReadonlyArray<MaterialLine>): ShoppingTotals {
  const totals: ShoppingTotals = { spent: 0, remaining: 0, spentEstimate: 0, satisfied: 0, total: lines.length };
  for (const line of lines) {
    const quantity = Math.max(0, Number(line.quantity) || 0);
    const estimate = Math.max(0, Number(line.unitPrice) || 0);
    const status = itemStatus(line);
    if (status !== 'needed') totals.satisfied += 1;
    if (status === 'purchased') {
      const actual = line.actualUnitPrice ?? estimate;
      totals.spent += quantity * actual;
      totals.spentEstimate += quantity * estimate;
    } else if (status === 'needed') {
      totals.remaining += quantity * estimate;
    }
  }
  return totals;
}

/** One material line behind a shopping row (GET /api/projects/:id/shopping, GET /api/shopping). */
export interface ShoppingSource {
  taskId: string;
  taskTitle: string;
  /** Subtask ids down to the node holding the line; empty = the task itself. */
  path: string[];
  nodeTitle: string;
  lineId: string;
  description: string;
  projectId: string | null;
  quantity: number;
  unit?: string;
  unitPrice: number;
  actualUnitPrice?: number;
  status: ItemStatus;
  store?: string;
  category?: string;
  note?: string;
  dueDate?: string;
  addedBy?: string;
  /** Who is picking it up. */
  assigneeId?: string;
  purchasedBy?: string;
  purchasedAt?: string;
  /** The viewer may check this line off. */
  canCheck: boolean;
  /** The viewer may edit or remove it. */
  canEdit: boolean;
}

/** Lines merged by normalised description + unit (and store, on the global page). */
export interface ShoppingRow {
  key: string;
  description: string;
  unit?: string;
  quantity: number;
  neededQuantity: number;
  status: ItemStatus;
  store?: string;
  category?: string;
  /** Earliest due date among the tasks still needing it. */
  neededBy: string | null;
  estimate: number;
  spent: number;
  /** Distinct assignees of the sources still needed (all sources when none are), sorted. */
  assigneeIds: string[];
  /** Some of those sources are unclaimed (only meaningful when `assigneeIds` is not empty). */
  partlyUnassigned: boolean;
  sources: ShoppingSource[];
}

export interface ShoppingRowTotals {
  rows: number;
  needed: number;
  estimate: number;
  spent: number;
}

export interface ProjectShoppingList {
  projectId: string;
  role: string;
  rows: ShoppingRow[];
  totals: ShoppingRowTotals;
  /** Display names of everyone a row is assigned to. */
  people: Record<string, string>;
}

export interface GlobalShoppingList {
  store: string | null;
  stores: string[];
  rows: ShoppingRow[];
  totals: ShoppingRowTotals;
  projects: Record<string, { name: string }>;
  /** Display names of everyone a row is assigned to. */
  people: Record<string, string>;
}

/** A comment on an item as the trip history keeps it (bodies cut to 500 characters). */
export interface ShoppingTripComment {
  userId: string;
  author: string;
  body: string;
  createdAt: string;
}

/** The `shopping_trip` activity written by "Finish trip". */
export interface ShoppingTrip {
  store: string | null;
  total: number;
  estimate: number;
  items: Array<{
    lineId: string;
    description: string;
    quantity: number;
    unit?: string;
    unitPrice: number;
    actualUnitPrice?: number;
    lineTotal: number;
    category?: string;
    store?: string;
    purchasedAt?: string;
    purchasedBy?: string;
    /** The item's comments, kept here when the trip removed the item (docs/Shopping_Plan.md §9). */
    comments?: ShoppingTripComment[];
  }>;
  skipped: Array<{ lineId: string; description: string; comments?: ShoppingTripComment[] }>;
  checkOffOrder: string[];
  buyers: string[];
  finishedBy: string;
  finishedAt: string;
}

/**
 * What an assignee label says: nothing when unclaimed, the person's name when one person has
 * it, "split" across people otherwise. `nameOf` returns null for someone it cannot name.
 */
export function assigneeLabel(
  assigneeIds: ReadonlyArray<string>,
  nameOf: (userId: string) => string | null,
  options: { partlyUnassigned?: boolean } = {}
): string | null {
  if (assigneeIds.length === 0) return null;
  const names = assigneeIds.map((id) => nameOf(id) ?? 'someone');
  const who = names.length === 1 ? names[0]! : names.length === 2 ? `${names[0]} & ${names[1]}` : `${names.length} people`;
  return options.partlyUnassigned ? `${who} + unclaimed` : who;
}

/** Shopping-mode "who" filter: everything, what I am getting, or mine plus what nobody claimed. */
export type AssigneeFilter = 'all' | 'mine' | 'mine_unclaimed';

export const UNCLAIMED_LABEL = 'Anyone';

export function matchesAssigneeFilter(
  line: Pick<MaterialLine, 'assigneeId'>,
  filter: AssigneeFilter,
  currentUserId: string | undefined
): boolean {
  if (filter === 'all') return true;
  if (line.assigneeId && line.assigneeId === currentUserId) return true;
  return filter === 'mine_unclaimed' && !line.assigneeId;
}

/** True when anyone on the list has claimed anything (the "who" controls stay hidden otherwise). */
export function anyAssigned(lines: ReadonlyArray<Pick<MaterialLine, 'assigneeId'>>): boolean {
  return lines.some((line) => Boolean(line.assigneeId));
}

/** Everyone who can see a project's lists, owner first: who a shopping item can be assigned to. */
export function projectMembers(
  project: Pick<Project, 'userId' | 'ownerEmail' | 'ownerDisplayName' | 'collaborators'> | null | undefined
): Array<{ userId: string; name: string }> {
  if (!project) return [];
  const members = [
    { userId: project.userId, name: project.ownerDisplayName || project.ownerEmail.split('@')[0] || 'Owner' },
    ...project.collaborators.map((collaborator) => ({
      userId: collaborator.userId,
      name: collaborator.displayName || collaborator.email.split('@')[0] || 'Member',
    })),
  ];
  const seen = new Set<string>();
  return members.filter((member) => member.userId && !seen.has(member.userId) && seen.add(member.userId));
}
