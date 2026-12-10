/**
 * Pure helpers behind the web shopping views (docs/Shopping_Plan.md §5.1–5.4): grouping a list
 * for the in-store view, turning steps into items, the "materials pending" check, and grouping
 * the global list by store and category.
 */

// Relative (not '@qtask/shared') so the node test runner can load this file without Vite's alias.
import {
  assigneeLabel,
  isItemSatisfied,
  itemStatus,
  matchesAssigneeFilter,
  parseShoppingItem,
  UNCLAIMED_LABEL,
  type AssigneeFilter,
} from '../../../shared/src/shopping';

export { projectMembers } from '../../../shared/src/shopping';
import type { ItemStatus, MaterialLine, Project, ShoppingRow, Subtask, Task, TaskStep } from '../types';

export type ShoppingGroupBy = 'category' | 'store' | 'assignee' | 'none';

export interface GroupShoppingOptions {
  /** Only lines this person is getting (and, with `mine_unclaimed`, lines nobody claimed). */
  who?: AssigneeFilter;
  currentUserId?: string;
  /** Names assignees for the `assignee` grouping; "you" for the current user. */
  nameOf?: (userId: string) => string | null;
}

export interface ShoppingLineGroup {
  key: string;
  label: string;
  lines: MaterialLine[];
}

export const NO_CATEGORY_LABEL = 'Other';
export const NO_STORE_LABEL = 'Any store';

function sameText(a: string | undefined, b: string | undefined): boolean {
  return (a ?? '').trim().toLowerCase() === (b ?? '').trim().toLowerCase();
}

/** A line belongs on a trip to `store` if it names that store or names none. */
export function lineMatchesStore(line: Pick<MaterialLine, 'store'>, store: string | null | undefined): boolean {
  if (!store) return true;
  return !line.store?.trim() || sameText(line.store, store);
}

/** Distinct store names on a list, first spelling wins, sorted. */
export function listStores(lines: ReadonlyArray<Pick<MaterialLine, 'store'>>): string[] {
  const stores = new Map<string, string>();
  for (const line of lines) {
    const store = line.store?.trim();
    if (store && !stores.has(store.toLowerCase())) stores.set(store.toLowerCase(), store);
  }
  return [...stores.values()].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
}

function compareLabels(a: string, b: string, fallback: string): number {
  if (a === fallback && b !== fallback) return 1;
  if (b === fallback && a !== fallback) return -1;
  return a.localeCompare(b, undefined, { sensitivity: 'base' });
}

/**
 * Splits a list for the in-store view: still-needed lines grouped by category or store (items
 * without one last), and everything already dealt with in the "In cart" section (bought first,
 * then on hand / skipped). List order is kept within a group.
 */
export function groupShoppingLines(
  lines: ReadonlyArray<MaterialLine>,
  groupBy: ShoppingGroupBy,
  store?: string | null,
  options: GroupShoppingOptions = {}
): { groups: ShoppingLineGroup[]; inCart: MaterialLine[] } {
  const who = options.who ?? 'all';
  const visible = lines.filter(
    (line) => lineMatchesStore(line, store) && matchesAssigneeFilter(line, who, options.currentUserId)
  );
  const needed = visible.filter((line) => !isItemSatisfied(line));
  const statusOrder: Record<ItemStatus, number> = { purchased: 0, on_hand: 1, skipped: 2, needed: 3 };
  const inCart = visible
    .filter((line) => isItemSatisfied(line))
    .map((line, index) => ({ line, index }))
    .sort((a, b) => statusOrder[itemStatus(a.line)] - statusOrder[itemStatus(b.line)] || a.index - b.index)
    .map(({ line }) => line);

  if (groupBy === 'none') {
    return { groups: needed.length > 0 ? [{ key: 'all', label: '', lines: needed }] : [], inCart };
  }

  if (groupBy === 'assignee') {
    const groups = new Map<string, ShoppingLineGroup>();
    for (const line of needed) {
      const id = line.assigneeId ?? '';
      let group = groups.get(id);
      if (!group) {
        const label = id
          ? id === options.currentUserId
            ? 'You'
            : options.nameOf?.(id) ?? 'Someone else'
          : UNCLAIMED_LABEL;
        group = { key: id || '__none__', label, lines: [] };
        groups.set(id, group);
      }
      group.lines.push(line);
    }
    // Yours first, unclaimed last, everyone else by name between.
    const rank = (group: ShoppingLineGroup) =>
      group.key === options.currentUserId ? 0 : group.key === '__none__' ? 2 : 1;
    return {
      groups: [...groups.values()].sort(
        (a, b) => rank(a) - rank(b) || a.label.localeCompare(b.label, undefined, { sensitivity: 'base' })
      ),
      inCart,
    };
  }

  const fallback = groupBy === 'category' ? NO_CATEGORY_LABEL : NO_STORE_LABEL;
  const groups = new Map<string, ShoppingLineGroup>();
  for (const line of needed) {
    const raw = (groupBy === 'category' ? line.category : line.store)?.trim();
    const key = raw ? raw.toLowerCase() : '';
    let group = groups.get(key);
    if (!group) {
      group = { key: key || '__none__', label: raw || fallback, lines: [] };
      groups.set(key, group);
    }
    group.lines.push(line);
  }
  return {
    groups: [...groups.values()].sort((a, b) => compareLabels(a.label, b.label, fallback)),
    inCart,
  };
}

/** Parsed items for "Convert steps to shopping items", keyed by the step they came from. */
export function stepsToShoppingItems(
  steps: ReadonlyArray<Pick<TaskStep, '_id' | 'text'>>
): Array<{ stepId: string; description: string; quantity: number; unit?: string }> {
  const items: Array<{ stepId: string; description: string; quantity: number; unit?: string }> = [];
  for (const step of steps) {
    if (!step._id) continue;
    const parsed = parseShoppingItem(step.text);
    if (!parsed) continue;
    items.push({
      stepId: step._id,
      description: parsed.description,
      quantity: parsed.quantity,
      ...(parsed.unit ? { unit: parsed.unit } : {}),
    });
  }
  return items;
}

type MaterialsNode = Pick<Task | Subtask, 'materials'> & { subtasks?: MaterialsNode[] };

/** Lines in a task or subtask tree still to buy, out of all lines. */
export function materialsPending(node: MaterialsNode): { needed: number; total: number } {
  let needed = 0;
  let total = 0;
  const visit = (current: MaterialsNode) => {
    for (const line of current.materials ?? []) {
      if (!line.description?.trim()) continue;
      total += 1;
      if (!isItemSatisfied(line)) needed += 1;
    }
    for (const child of current.subtasks ?? []) visit(child);
  };
  visit(node);
  return { needed, total };
}

/** "2 kg", "3 ×", "1.5 l" — empty for a single unit-less item. */
export function formatQuantity(quantity: number, unit?: string): string {
  const q = Number(quantity) || 0;
  const rounded = Math.round(q * 1000) / 1000;
  if (unit) return `${rounded} ${unit}`;
  return rounded === 1 || rounded === 0 ? '' : `${rounded} ×`;
}

/** Display name for a user id on a shared list, from the project's members. */
export function memberName(
  userId: string | undefined,
  project: Pick<Project, 'userId' | 'ownerEmail' | 'ownerDisplayName' | 'collaborators'> | null | undefined,
  currentUserId?: string
): string | null {
  if (!userId) return null;
  if (userId === currentUserId) return 'you';
  if (project) {
    if (project.userId === userId) return project.ownerDisplayName || project.ownerEmail.split('@')[0] || null;
    const member = project.collaborators.find((collaborator) => collaborator.userId === userId);
    if (member) return member.displayName || member.email.split('@')[0] || null;
  }
  return null;
}

export interface ShoppingStoreGroup {
  store: string | null;
  label: string;
  categories: Array<{ category: string | null; label: string; rows: ShoppingRow[] }>;
}

/** Global Shopping page: rows by store (no store last), then category (none last). */
export function groupRowsByStoreAndCategory(rows: ReadonlyArray<ShoppingRow>): ShoppingStoreGroup[] {
  const stores = new Map<string, ShoppingStoreGroup>();
  for (const row of rows) {
    const store = row.store?.trim() || null;
    const storeKey = store?.toLowerCase() ?? '';
    let storeGroup = stores.get(storeKey);
    if (!storeGroup) {
      storeGroup = { store, label: store ?? NO_STORE_LABEL, categories: [] };
      stores.set(storeKey, storeGroup);
    }
    const category = row.category?.trim() || null;
    let categoryGroup = storeGroup.categories.find((group) => sameText(group.category ?? '', category ?? ''));
    if (!categoryGroup) {
      categoryGroup = { category, label: category ?? NO_CATEGORY_LABEL, rows: [] };
      storeGroup.categories.push(categoryGroup);
    }
    categoryGroup.rows.push(row);
  }
  const groups = [...stores.values()].sort((a, b) => compareLabels(a.label, b.label, NO_STORE_LABEL));
  for (const group of groups) {
    group.categories.sort((a, b) => compareLabels(a.label, b.label, NO_CATEGORY_LABEL));
  }
  return groups;
}

/** The status a merged row moves every checkable source to when its box is ticked. */
export function nextRowStatus(row: Pick<ShoppingRow, 'status'>): ItemStatus {
  return row.status === 'needed' ? 'purchased' : 'needed';
}

/** Sources a tick should patch: the ones the user may check that are not already there. */
export function sourcesToPatch(row: ShoppingRow, status: ItemStatus) {
  return row.sources.filter((source) => {
    if (!source.canCheck) return false;
    if (status === 'needed') return source.status === 'purchased';
    return source.status === 'needed';
  });
}

/**
 * The "who is getting it" text for a merged row, or null when nobody has claimed it. One
 * person: "Ada is getting it". Split across sources: "getting it: you & Ada (+ unclaimed)".
 */
export function rowAssigneeText(
  row: Pick<ShoppingRow, 'assigneeIds' | 'partlyUnassigned'>,
  people: Record<string, string> | undefined,
  currentUserId: string | undefined
): string | null {
  const ids = row.assigneeIds ?? [];
  const nameOf = (id: string) => (id === currentUserId ? 'you' : people?.[id] ?? null);
  const label = assigneeLabel(ids, nameOf, { partlyUnassigned: row.partlyUnassigned });
  if (!label) return null;
  if (ids.length === 1 && !row.partlyUnassigned) return label === 'you' ? "you're getting it" : `${label} is getting it`;
  return `getting it: ${label}`;
}
