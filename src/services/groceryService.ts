/**
 * What shopping mode needs besides the list itself (docs/Shopping_Plan.md §5.6, §7 Phases 4 and
 * 7): the stores the list can be shopped at, "you usually buy …" suggestions from the list's trip
 * history, and its usual items.
 */

import { collection } from '../data/index.js';
import type { ActivityDoc, TaskDoc } from '../data/documents.js';
import { roleAtLeast } from '../types/project.js';
import { canManageStores, canUseStores, itemKeyOf } from '../types/store.js';
import { HttpError } from '../utils/httpError.js';
import { lineStatus } from '../utils/materialLine.js';
import { cadenceSuggestions, purchaseHistory, type CadenceSuggestion, type TripForCadence } from '../utils/shoppingCadence.js';
import { serializeStaples } from '../utils/staples.js';
import { itemMemoryService } from './itemMemoryService.js';
import { serializeStore, storeService } from './storeService.js';
import { taskService } from './taskService.js';

/** Trips read for suggestions: enough for a weekly list's year. */
const TRIP_HISTORY_LIMIT = 60;
const SUGGESTION_LIMIT = 8;

function ownLines(task: TaskDoc, path: string[]): Array<Record<string, unknown>> {
  let node: Record<string, unknown> | undefined = task as unknown as Record<string, unknown>;
  for (const id of path) {
    const subtasks: Array<Record<string, unknown>> = Array.isArray(node?.subtasks)
      ? (node!.subtasks as Array<Record<string, unknown>>)
      : [];
    node = subtasks.find((subtask) => String(subtask._id) === id);
    if (!node) return [];
  }
  return Array.isArray(node.materials) ? (node.materials as Array<Record<string, unknown>>) : [];
}

function neededKeys(task: TaskDoc, path: string[]): Set<string> {
  return new Set(
    ownLines(task, path)
      .filter((line) => lineStatus(line) === 'needed')
      .map((line) => itemKeyOf(String(line.description ?? '')))
  );
}

export class GroceryService {
  async suggestionsFor(userId: string, task: TaskDoc, path: string[] = [], now: Date = new Date()): Promise<CadenceSuggestion[]> {
    const trips = await collection<ActivityDoc>('activities').find(
      { taskId: String(task._id), action: 'shopping_trip' },
      { sort: { createdAt: -1 }, limit: TRIP_HISTORY_LIMIT }
    );
    const samePath = trips.filter((trip) => {
      const tripPath = Array.isArray(trip.details?.path) ? (trip.details!.path as string[]) : [];
      return tripPath.join(',') === path.join(',');
    });
    const history = purchaseHistory(samePath.map((trip) => (trip.details ?? {}) as TripForCadence));
    if (history.size === 0) return [];
    const memories = await itemMemoryService.many(
      userId,
      [...history.values()].map((entry) => entry.description)
    );
    const dismissed = new Map<string, Date>();
    for (const [key, memory] of memories) {
      if (memory.suggestionDismissedAt) dismissed.set(key, new Date(memory.suggestionDismissedAt));
    }
    return cadenceSuggestions(history, now, { exclude: neededKeys(task, path), dismissed }).slice(0, SUGGESTION_LIMIT);
  }

  /**
   * GET /api/tasks/:id/shopping/context — one round trip for shopping mode: stores (with walking
   * order), what the user may do with them, suggestions and usual items.
   */
  async context(userId: string, taskId: string, path: string[] = []) {
    const { task, role } = await taskService.assertTaskAccess(userId, taskId, 'viewer');
    taskService.assertSubtaskPathExists(task as never, path);
    const scope = await storeService.taskScope(userId, task, role);
    const stores = await storeService.storesForScope(userId, scope);
    const suggestions = roleAtLeast(role, 'editor') ? await this.suggestionsFor(userId, task, path) : [];
    return {
      taskId,
      role,
      stores: stores.map(serializeStore),
      storeProjectId: scope.homeProjectId,
      canUseStores: canUseStores(scope.role) && roleAtLeast(role, 'executor'),
      canManageStores: canManageStores(scope.role),
      suggestions,
      staples: serializeStaples(task.staples),
      canEditStaples: roleAtLeast(role, 'editor'),
    };
  }

  /** POST /api/tasks/:id/shopping/stores — the list's store by name, created on first use. */
  async resolveStore(userId: string, taskId: string, name: string) {
    const { task, role } = await taskService.assertTaskAccess(userId, taskId, 'executor');
    const scope = await storeService.taskScope(userId, task, role);
    const { store, created } = await storeService.resolveStoreForScope(userId, scope, name);
    return { store: serializeStore(store), created };
  }

  /**
   * POST /api/tasks/:id/shopping/staples/add — re-adds usual items (all, or the ids given). One
   * already on the list as still needed is skipped.
   */
  async addStaples(userId: string, taskId: string, ids: string[] | undefined, path: string[] = []) {
    const { task, role } = await taskService.assertTaskAccess(userId, taskId, 'editor');
    if (!roleAtLeast(role, 'editor')) throw new HttpError(403, 'Insufficient project permissions');
    taskService.assertSubtaskPathExists(task as never, path);
    const staples = serializeStaples(task.staples);
    const wanted = ids ? staples.filter((staple) => ids.includes(staple._id)) : staples;
    const onList = neededKeys(task, path);
    const toAdd = wanted.filter((staple) => !onList.has(itemKeyOf(staple.description)));
    const skipped = wanted.filter((staple) => onList.has(itemKeyOf(staple.description))).map((staple) => staple._id);
    if (toAdd.length === 0) {
      const current = await taskService.getTask(userId, taskId);
      return { task: current, added: [] as string[], skipped };
    }
    const result = await taskService.addMaterials(
      userId,
      taskId,
      path,
      toAdd.map((staple) => ({
        description: staple.description,
        quantity: staple.quantity,
        ...(staple.unit ? { unit: staple.unit } : {}),
        ...(staple.category ? { category: staple.category } : {}),
        ...(staple.store ? { store: staple.store } : {}),
      }))
    );
    if (!result) throw new HttpError(404, 'Task not found');
    return { task: result.task, added: result.lineIds, skipped };
  }

  async dismissSuggestion(userId: string, taskId: string, item: string): Promise<void> {
    await taskService.assertTaskAccess(userId, taskId, 'viewer');
    if (!item.trim()) throw new HttpError(400, 'item is required');
    await itemMemoryService.dismissSuggestion(userId, item);
  }
}


export const groceryService = new GroceryService();
