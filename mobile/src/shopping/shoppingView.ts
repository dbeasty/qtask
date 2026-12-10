/**
 * Pure helpers behind the shopping-mode screen: flatten a task's lines (its own and its
 * subtasks'), lay queued outbox changes over them, filter and group for display.
 */

import {
  itemStatus,
  matchesAssigneeFilter,
  UNCLAIMED_LABEL,
  type AssigneeFilter,
  type ItemStatus,
  type MaterialLine,
  type MaterialLinePatch,
  type Subtask,
  type Task,
} from '@qtask/shared';
import type { OutboxOp } from './outbox';

export interface ShoppingLine {
  line: MaterialLine & { _id: string };
  /** Subtask ids from the task down to the line's owner; empty for the task's own lines. */
  path: string[];
  /** Title of the subtask the line belongs to, if any. */
  owner?: string;
  /** A queued change for this line has not reached the server yet. */
  pending: boolean;
}

export const NO_GROUP = 'Other';

export function flattenTaskLines(task: Pick<Task, 'materials' | 'subtasks'>): ShoppingLine[] {
  const out: ShoppingLine[] = [];
  const visit = (materials: MaterialLine[] | undefined, path: string[], owner?: string) => {
    for (const line of materials ?? []) {
      if (!line._id) continue;
      out.push({ line: line as ShoppingLine['line'], path, owner, pending: false });
    }
  };
  visit(task.materials, []);
  const walk = (subtasks: Subtask[] | undefined, path: string[]) => {
    for (const sub of subtasks ?? []) {
      const subPath = [...path, sub._id];
      visit(sub.materials, subPath, sub.title);
      walk(sub.subtasks, subPath);
    }
  };
  walk(task.subtasks, []);
  return out;
}

/** True when a task has anything to shop for (its own lines or any subtask's). */
export function taskHasMaterials(task: Pick<Task, 'materials' | 'subtasks'>): boolean {
  return flattenTaskLines(task).length > 0;
}

function applyPatch(line: ShoppingLine['line'], body: Record<string, unknown>): ShoppingLine['line'] {
  const next: Record<string, unknown> = { ...line };
  for (const [key, value] of Object.entries(body)) {
    if (value === null || (key === 'status' && value === 'needed')) delete next[key];
    else if (value !== undefined) next[key] = value;
  }
  if (next.status !== 'purchased') {
    delete next.purchasedAt;
    delete next.purchasedBy;
  }
  return next as unknown as ShoppingLine['line'];
}

/** Server lines with this task's queued ops applied on top, in queue order. */
export function applyPendingOps(lines: ShoppingLine[], ops: readonly OutboxOp[], taskId: string): ShoppingLine[] {
  let result = lines.map((l) => ({ ...l }));
  for (const op of ops) {
    if (op.taskId !== taskId) continue;
    const index = result.findIndex((l) => l.line._id === op.lineId);
    if (op.type === 'add') {
      if (index >= 0) continue; // already on the server copy
      const line = applyPatch(
        { _id: op.lineId, description: '', quantity: 1, unitPrice: 0 },
        op.body as Record<string, unknown>
      );
      result.push({ line, path: op.path ?? [], pending: true });
    } else if (index >= 0) {
      if (op.type === 'delete') {
        result = result.filter((_, i) => i !== index);
      } else {
        const current = result[index]!;
        result[index] = { ...current, line: applyPatch(current.line, op.body as Record<string, unknown>), pending: true };
      }
    }
  }
  return result;
}

export function storesOf(lines: ShoppingLine[]): string[] {
  const set = new Set<string>();
  for (const l of lines) if (l.line.store?.trim()) set.add(l.line.store.trim());
  return [...set].sort((a, b) => a.localeCompare(b));
}

export function filterByStore(lines: ShoppingLine[], store: string | null): ShoppingLine[] {
  if (!store) return lines;
  return lines.filter((l) => l.line.store?.trim() === store);
}

export function filterByAssignee(
  lines: ShoppingLine[],
  filter: AssigneeFilter,
  currentUserId: string | undefined
): ShoppingLine[] {
  if (filter === 'all') return lines;
  return lines.filter((l) => matchesAssigneeFilter(l.line, filter, currentUserId));
}

export type GroupBy = 'category' | 'store' | 'assignee';

export interface GroupOptions {
  currentUserId?: string;
  /** Names an assignee for the `assignee` grouping. */
  nameOf?: (userId: string) => string | null;
}

export const YOU_LABEL = 'You';

export interface ShoppingSection {
  title: string;
  data: ShoppingLine[];
}

export interface GroupedLines {
  /** Still to buy, grouped; groups sorted by name with "Other" last. */
  needed: ShoppingSection[];
  /** Bought on this trip. */
  inCart: ShoppingLine[];
  /** On hand or skipped. */
  setAside: ShoppingLine[];
}

export function groupLines(lines: ShoppingLine[], groupBy: GroupBy, options: GroupOptions = {}): GroupedLines {
  const groups = new Map<string, ShoppingLine[]>();
  const assigneeKey = (line: MaterialLine): string => {
    if (!line.assigneeId) return UNCLAIMED_LABEL;
    if (line.assigneeId === options.currentUserId) return YOU_LABEL;
    return options.nameOf?.(line.assigneeId) ?? 'Someone else';
  };
  const inCart: ShoppingLine[] = [];
  const setAside: ShoppingLine[] = [];
  for (const l of lines) {
    const status: ItemStatus = itemStatus(l.line);
    if (status === 'purchased') inCart.push(l);
    else if (status !== 'needed') setAside.push(l);
    else {
      const key =
        groupBy === 'assignee'
          ? assigneeKey(l.line)
          : (groupBy === 'category' ? l.line.category : l.line.store)?.trim() || NO_GROUP;
      const group = groups.get(key);
      if (group) group.push(l);
      else groups.set(key, [l]);
    }
  }
  // Fallback group last; by who, yours first and unclaimed last.
  const last = groupBy === 'assignee' ? UNCLAIMED_LABEL : NO_GROUP;
  const first = groupBy === 'assignee' ? YOU_LABEL : undefined;
  const needed = [...groups.entries()]
    .sort(([a], [b]) =>
      a === first ? -1 : b === first ? 1 : a === last ? 1 : b === last ? -1 : a.localeCompare(b)
    )
    .map(([title, data]) => ({ title, data }));
  return { needed, inCart, setAside };
}

export function formatMoney(amount: number): string {
  return amount.toFixed(2);
}

/** "2 kg", "3", "" for a single unitless item. */
export function formatQuantity(line: Pick<MaterialLine, 'quantity' | 'unit'>): string {
  const q = Number(line.quantity) || 0;
  const qty = Number.isInteger(q) ? String(q) : String(Math.round(q * 1000) / 1000);
  if (line.unit) return `${qty} ${line.unit}`;
  return q === 1 ? '' : qty;
}

/** Parses a price typed by the user ("3,49", "$3.49"); undefined if blank or invalid. */
export function parsePrice(input: string): number | undefined {
  const cleaned = input.replace(/[^\d.,]/g, '').replace(',', '.');
  if (!cleaned) return undefined;
  const n = Number(cleaned);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

export interface EditValues {
  description: string;
  quantity: number;
  unit: string;
  unitPrice: number;
  actualUnitPrice?: number;
  category: string;
  store: string;
  note: string;
  /** '' = anyone; undefined = the editor did not offer the choice (leave it as it is). */
  assigneeId?: string;
}

/** The PATCH body for an edit: only fields that changed; blank optional text clears it. */
export function editPatch(line: MaterialLine, values: EditValues): MaterialLinePatch {
  const patch: MaterialLinePatch = {};
  if (values.description !== line.description) patch.description = values.description;
  if (values.quantity !== line.quantity) patch.quantity = values.quantity;
  if (values.unitPrice !== (line.unitPrice ?? 0)) patch.unitPrice = values.unitPrice;
  if (values.actualUnitPrice !== line.actualUnitPrice) patch.actualUnitPrice = values.actualUnitPrice ?? null;
  for (const key of ['unit', 'category', 'store', 'note'] as const) {
    const next = values[key];
    if (next !== (line[key] ?? '')) patch[key] = next || null;
  }
  if (values.assigneeId !== undefined && values.assigneeId !== (line.assigneeId ?? '')) {
    patch.assigneeId = values.assigneeId || null;
  }
  return patch;
}
