/**
 * Shopping lists derived from material lines (docs/Shopping_Plan.md §5.3, §5.4): the project
 * Shopping tab (every line in a project subtree, duplicates merged) and the global Shopping page
 * (every needed line the user can reach, by store). Nothing here is stored; rows point back at
 * the lines they came from, and clients check a row off by patching each source line.
 */

import { collection } from '../data/index.js';
import type { TaskDoc, UserDoc } from '../data/documents.js';
import { roleAtLeast, type ProjectRole } from '../types/project.js';
import type { ItemStatus } from '../types/task.js';
import { lineStatus, normalizeItemKey } from '../utils/materialLine.js';
import { projectService } from './projectService.js';

function taskDocs() {
  return collection<TaskDoc>('tasks');
}

function userDocs() {
  return collection<UserDoc>('users');
}

export interface ShoppingSource {
  taskId: string;
  taskTitle: string;
  /** Subtask ids from the task down to the node holding the line; empty = the task itself. */
  path: string[];
  /** Title of the task or subtask the line sits on. */
  nodeTitle: string;
  lineId: string;
  /** The line's own description (rows show the first source's). */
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
  /** Due date of the node using the line (nearest ancestor's when it has none). */
  dueDate?: string;
  addedBy?: string;
  /** Who is picking it up. */
  assigneeId?: string;
  purchasedBy?: string;
  purchasedAt?: string;
  /** The user may check this line off (executor or better). */
  canCheck: boolean;
  /** The user may edit or remove it (editor or better). */
  canEdit: boolean;
}

export interface ShoppingRow {
  /** Merge key: normalised description + unit (+ store on the global page). */
  key: string;
  description: string;
  unit?: string;
  /** All sources together. */
  quantity: number;
  /** Sources still needed. */
  neededQuantity: number;
  /** needed while any source is; otherwise the sources' shared status (purchased if mixed). */
  status: ItemStatus;
  store?: string;
  category?: string;
  /** Earliest due date among the tasks still needing it (any source when none still need it). */
  neededBy: string | null;
  /** Needed sources at the estimate. */
  estimate: number;
  /** Purchased sources at the actual price (estimate when none entered). */
  spent: number;
  /**
   * Distinct assignees of the sources still needed (of all sources when none are), sorted.
   * Empty = nobody has claimed it; more than one = the row is split between people.
   */
  assigneeIds: string[];
  /** Some of those sources have no assignee (only meaningful when `assigneeIds` is not empty). */
  partlyUnassigned: boolean;
  sources: ShoppingSource[];
}

type Node = Record<string, unknown> & { subtasks?: Node[]; materials?: Array<Record<string, unknown>> };

function num(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function iso(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function docProjectIds(task: { projectId?: unknown; projectIds?: unknown }): string[] {
  const ids = Array.isArray(task.projectIds) ? task.projectIds.map(String).filter(Boolean) : [];
  if (ids.length === 0 && task.projectId) ids.push(String(task.projectId));
  return [...new Set(ids)];
}

type RoleMap = Map<string, { role: ProjectRole; name: string }>;

function taskRole(task: TaskDoc, userId: string, roles: RoleMap): { role: ProjectRole | null; projectId: string | null } {
  let best: ProjectRole | null = null;
  let bestProject: string | null = null;
  for (const projectId of docProjectIds(task)) {
    const access = roles.get(projectId);
    if (!access) continue;
    if (!best || roleAtLeast(access.role, best)) {
      best = access.role;
      bestProject = projectId;
    }
  }
  if (!best && task.userId === userId) return { role: 'owner', projectId: docProjectIds(task)[0] ?? null };
  return { role: best, projectId: bestProject };
}

/** Every material line in a task tree, with where it lives and who may change it. */
export function collectTaskSources(
  task: TaskDoc,
  role: ProjectRole,
  projectId: string | null
): ShoppingSource[] {
  const sources: ShoppingSource[] = [];
  const canCheck = roleAtLeast(role, 'executor');
  const canEdit = roleAtLeast(role, 'editor');
  const taskTitle = String(task.title ?? '');
  const visit = (node: Node, path: string[], inheritedDue: string | undefined) => {
    const dueDate = iso(node.dueDate) ?? inheritedDue;
    for (const line of node.materials ?? []) {
      const description = String(line.description ?? '').trim();
      if (!description) continue;
      const source: ShoppingSource = {
        taskId: String(task._id),
        taskTitle,
        path,
        nodeTitle: path.length === 0 ? taskTitle : String(node.title ?? ''),
        lineId: String(line._id),
        description,
        projectId,
        quantity: num(line.quantity),
        unitPrice: num(line.unitPrice),
        status: lineStatus(line),
        canCheck,
        canEdit,
      };
      const unit = str(line.unit);
      if (unit) source.unit = unit;
      if (line.actualUnitPrice !== undefined && line.actualUnitPrice !== null) {
        source.actualUnitPrice = num(line.actualUnitPrice);
      }
      const store = str(line.store);
      if (store) source.store = store;
      const category = str(line.category);
      if (category) source.category = category;
      const note = str(line.note);
      if (note) source.note = note;
      if (dueDate) source.dueDate = dueDate;
      const addedBy = str(line.addedBy);
      if (addedBy) source.addedBy = addedBy;
      const assigneeId = str(line.assigneeId);
      if (assigneeId) source.assigneeId = assigneeId;
      const purchasedBy = str(line.purchasedBy);
      if (purchasedBy) source.purchasedBy = purchasedBy;
      const purchasedAt = iso(line.purchasedAt);
      if (purchasedAt) source.purchasedAt = purchasedAt;
      sources.push(source);
    }
    for (const child of node.subtasks ?? []) {
      visit(child, [...path, String(child._id)], dueDate);
    }
  };
  visit(task as unknown as Node, [], undefined);
  return sources;
}

function earliest(dates: Array<string | undefined>): string | null {
  const present = dates.filter((date): date is string => Boolean(date)).sort();
  return present[0] ?? null;
}

/** Merges sources into rows by item key (and store, when `byStore`). */
export function mergeShoppingSources(sources: ShoppingSource[], options: { byStore?: boolean } = {}): ShoppingRow[] {
  const rows = new Map<string, ShoppingRow>();
  for (const source of sources) {
    const itemKey = normalizeItemKey(source.description, source.unit);
    const key = options.byStore ? `${itemKey}@${(source.store ?? '').trim().toLowerCase()}` : itemKey;
    let row = rows.get(key);
    if (!row) {
      row = {
        key,
        description: source.description,
        quantity: 0,
        neededQuantity: 0,
        status: source.status,
        neededBy: null,
        estimate: 0,
        spent: 0,
        assigneeIds: [],
        partlyUnassigned: false,
        sources: [],
      };
      if (source.unit) row.unit = source.unit;
      rows.set(key, row);
    }
    row.sources.push(source);
    row.quantity += source.quantity;
    if (source.status === 'needed') {
      row.neededQuantity += source.quantity;
      row.estimate += source.quantity * source.unitPrice;
    } else if (source.status === 'purchased') {
      row.spent += source.quantity * (source.actualUnitPrice ?? source.unitPrice);
    }
    if (!row.store && source.store) row.store = source.store;
    if (!row.category && source.category) row.category = source.category;
  }

  for (const row of rows.values()) {
    const statuses = new Set(row.sources.map((source) => source.status));
    row.status = statuses.has('needed')
      ? 'needed'
      : statuses.size === 1
        ? [...statuses][0]!
        : 'purchased';
    const needed = row.sources.filter((source) => source.status === 'needed');
    const relevant = needed.length > 0 ? needed : row.sources;
    row.neededBy = earliest(relevant.map((source) => source.dueDate));
    row.assigneeIds = [...new Set(relevant.map((source) => source.assigneeId).filter((id): id is string => Boolean(id)))].sort();
    row.partlyUnassigned = row.assigneeIds.length > 0 && relevant.some((source) => !source.assigneeId);
    row.quantity = Math.round(row.quantity * 1000) / 1000;
    row.neededQuantity = Math.round(row.neededQuantity * 1000) / 1000;
    row.estimate = Math.round(row.estimate * 100) / 100;
    row.spent = Math.round(row.spent * 100) / 100;
  }
  return [...rows.values()];
}

function compareText(a: string | undefined, b: string | undefined): number {
  if (a && !b) return -1;
  if (!a && b) return 1;
  return (a ?? '').localeCompare(b ?? '', undefined, { sensitivity: 'base' });
}

/** Needed first; then what blocks the earliest job; then alphabetical. */
function sortProjectRows(rows: ShoppingRow[]): ShoppingRow[] {
  return rows.sort((a, b) => {
    const aNeeded = a.status === 'needed' ? 0 : 1;
    const bNeeded = b.status === 'needed' ? 0 : 1;
    if (aNeeded !== bNeeded) return aNeeded - bNeeded;
    if (a.neededBy !== b.neededBy) {
      if (!a.neededBy) return 1;
      if (!b.neededBy) return -1;
      return a.neededBy < b.neededBy ? -1 : 1;
    }
    return compareText(a.description, b.description);
  });
}

/** By store (no store last), category (none last), then description. */
function sortGlobalRows(rows: ShoppingRow[]): ShoppingRow[] {
  return rows.sort(
    (a, b) =>
      compareText(a.store, b.store) ||
      compareText(a.category, b.category) ||
      compareText(a.description, b.description)
  );
}

function totalsOf(rows: ShoppingRow[]) {
  let estimate = 0;
  let spent = 0;
  let needed = 0;
  for (const row of rows) {
    estimate += row.estimate;
    spent += row.spent;
    if (row.status === 'needed') needed += 1;
  }
  return {
    rows: rows.length,
    needed,
    estimate: Math.round(estimate * 100) / 100,
    spent: Math.round(spent * 100) / 100,
  };
}

/** Display names for everyone a row is assigned to, so clients need no member list. */
async function peopleOf(rows: ShoppingRow[]): Promise<Record<string, string>> {
  const ids = [...new Set(rows.flatMap((row) => row.sources.map((source) => source.assigneeId)))].filter(
    (id): id is string => Boolean(id)
  );
  if (ids.length === 0) return {};
  const users = await userDocs().find({ _id: { $in: ids } }, { select: 'email displayName' });
  return Object.fromEntries(
    users.map((user) => [String(user._id), user.displayName || String(user.email ?? '').split('@')[0] || 'someone'])
  );
}

export class ShoppingService {
  /** GET /api/projects/:id/shopping — every line in the project and its sub-projects. */
  async getProjectShopping(userId: string, projectId: string) {
    const { role: projectRole } = await projectService.assertProjectAccess(userId, projectId, 'viewer');
    const roles = await projectService.listAccessibleProjectRoles(userId);
    const subtree = [projectId, ...(await projectService.getDescendantProjectIds(projectId))].filter(
      (id) => roles.has(id)
    );
    const tasks = await taskDocs().find(
      {
        staging: { $exists: false },
        $or: [{ projectIds: { $in: subtree } }, { projectId: { $in: subtree } }],
      },
      { select: '_id title userId projectId projectIds dueDate materials subtasks' }
    );
    const subtreeSet = new Set(subtree);
    const sources: ShoppingSource[] = [];
    const seen = new Set<string>();
    for (const task of tasks) {
      const id = String(task._id);
      if (seen.has(id)) continue;
      seen.add(id);
      const { role } = taskRole(task, userId, roles);
      if (!role) continue;
      const inSubtree = docProjectIds(task).find((pid) => subtreeSet.has(pid)) ?? projectId;
      sources.push(...collectTaskSources(task, role, inSubtree));
    }
    const rows = sortProjectRows(mergeShoppingSources(sources));
    return { projectId, role: projectRole, rows, totals: totalsOf(rows), people: await peopleOf(rows) };
  }

  /**
   * GET /api/shopping — every needed line across everything the user can reach. With `store`,
   * only lines at that store plus lines that name no store (they can be bought anywhere).
   */
  async getAllShopping(userId: string, options: { store?: string } = {}) {
    const roles = await projectService.listAccessibleProjectRoles(userId);
    const projectIds = [...roles.keys()];
    const tasks = await taskDocs().find(
      {
        staging: { $exists: false },
        $or:
          projectIds.length > 0
            ? [{ userId }, { projectIds: { $in: projectIds } }, { projectId: { $in: projectIds } }]
            : [{ userId }],
      },
      { select: '_id title userId projectId projectIds dueDate materials subtasks' }
    );
    const wantedStore = options.store?.trim().toLowerCase() || undefined;
    const stores = new Map<string, string>();
    const sources: ShoppingSource[] = [];
    for (const task of tasks) {
      const { role, projectId } = taskRole(task, userId, roles);
      if (!role) continue;
      for (const source of collectTaskSources(task, role, projectId)) {
        if (source.status !== 'needed') continue;
        if (source.store) stores.set(source.store.toLowerCase(), stores.get(source.store.toLowerCase()) ?? source.store);
        if (wantedStore && source.store && source.store.trim().toLowerCase() !== wantedStore) continue;
        sources.push(source);
      }
    }
    const rows = sortGlobalRows(mergeShoppingSources(sources, { byStore: true }));
    const projects = Object.fromEntries(
      [...roles.entries()].map(([id, info]) => [id, { name: info.name }])
    );
    return {
      store: options.store?.trim() || null,
      stores: [...stores.values()].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' })),
      rows,
      totals: totalsOf(rows),
      projects,
      people: await peopleOf(rows),
    };
  }
}

export const shoppingService = new ShoppingService();
