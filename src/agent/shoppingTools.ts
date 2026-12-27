/**
 * Shopping tools for the in-app agent and MCP (docs/Shopping_Plan.md §6).
 *
 * Every write goes through the per-item service methods (`taskService.addMaterial` /
 * `updateMaterial`), never a whole `materials` array, so the agent cannot lose a check-off
 * someone made in the store a moment earlier (§4). Writes are proposals like every other agent
 * write: nothing changes until the user approves.
 */

import { z } from 'zod';
import { attachmentDocs } from '../services/attachmentCascade.js';
import { conversationService } from '../services/conversationService.js';
import { isPhotoReadMode, PHOTO_READ_MODES, photoVisionService, type PhotoReadMode } from '../services/photoVisionService.js';
import { taskService } from '../services/taskService.js';
import { describeLocation, storeLocationDocs, storeService } from '../services/storeService.js';
import { itemKeyOf, storeNameKey } from '../types/store.js';
import { ITEM_STATUSES, type ItemStatus, type MaterialLineInput } from '../types/task.js';
import { HttpError } from '../utils/httpError.js';
import { MATERIAL_TEXT_LIMITS } from '../utils/materialLine.js';
import { parseAgentShoppingText, normalizeUnit } from '../utils/shoppingParse.js';
import type { ToolDefinition, ToolExecutionContext, ToolResult } from './tools.js';

const OBJECT_ID_PATTERN = /^[0-9a-f]{24}$/i;
const objectIdMessage =
  'must be a real 24-character hex id copied from a previous tool result. Do not invent ids — use get_shopping_list, find_tasks or get_task to look up the real id first';
const objectIdSchema = z.string().regex(OBJECT_ID_PATTERN, objectIdMessage);

/** Title of the list created when the user has no open shopping list yet. */
export const DEFAULT_SHOPPING_LIST_TITLE = 'Groceries';

/** Prefix put on the note of every line `plan_materials` adds, so estimates stay recognisable. */
export const PLAN_ESTIMATE_NOTE = 'AI estimate — check quantity and price';

/** Cap on lines `get_shopping_list` returns, to keep small-model context small. */
const LIST_ITEM_LIMIT = 150;
const OPEN_TASK_STATUSES = ['todo', 'in_progress'];

const itemStatusSchema = z.enum(ITEM_STATUSES as unknown as [ItemStatus, ...ItemStatus[]]);

const shoppingItemSchema = z.object({
  description: z.string().trim().min(1).max(MATERIAL_TEXT_LIMITS.description),
  quantity: z.number().positive().optional(),
  unit: z.string().trim().max(MATERIAL_TEXT_LIMITS.unit).optional(),
  unitPrice: z.number().min(0).optional(),
  category: z.string().trim().max(MATERIAL_TEXT_LIMITS.category).optional(),
  store: z.string().trim().max(MATERIAL_TEXT_LIMITS.store).optional(),
  note: z.string().trim().max(MATERIAL_TEXT_LIMITS.note).optional(),
  url: z.string().trim().max(MATERIAL_TEXT_LIMITS.url).optional(),
});

type ShoppingItemInput = z.infer<typeof shoppingItemSchema>;

const planItemSchema = shoppingItemSchema.extend({
  quantity: z.number().positive(),
});

const itemJsonSchema = {
  type: 'object',
  properties: {
    description: { type: 'string', description: 'What to buy, e.g. "Milk" or "Roofing nails"' },
    quantity: { type: 'number', minimum: 0, description: 'Default 1' },
    unit: { type: 'string', description: 'pcs, kg, lb, l, pack, box, bundle, sq ft, ...' },
    unitPrice: { type: 'number', minimum: 0, description: 'Estimated price per unit' },
    category: { type: 'string', description: 'Aisle or trade; filled in automatically when omitted' },
    store: { type: 'string', description: 'Preferred store name' },
    note: { type: 'string' },
    url: { type: 'string' },
  },
  required: ['description'],
} as const;

function ok(text: string): ToolResult {
  return { success: true, text };
}

function err(text: string): ToolResult {
  return { success: false, text };
}

function cleanText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

/** Turns a tool's `items` (free text, strings, or objects) into item inputs. */
export function itemsFromToolInput(raw: unknown): ShoppingItemInput[] {
  if (typeof raw === 'string') {
    return parseAgentShoppingText(raw).map((parsed) => ({ ...parsed }));
  }
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry): ShoppingItemInput[] => {
    if (typeof entry === 'string') return parseAgentShoppingText(entry).map((parsed) => ({ ...parsed }));
    return [entry as ShoppingItemInput];
  });
}

function toLineInput(item: ShoppingItemInput, extraNote?: string): MaterialLineInput {
  const description = item.description.trim();
  const unit = cleanText(item.unit);
  const note = [extraNote, cleanText(item.note)].filter(Boolean).join(' · ');
  const line: MaterialLineInput = {
    description,
    quantity: item.quantity ?? 1,
    unitPrice: item.unitPrice ?? 0,
  };
  if (unit) line.unit = normalizeUnit(unit) ?? unit;
  // Left out, the category comes from what the user last gave the item, else the keyword
  // categoriser (taskService.addMaterial).
  const category = cleanText(item.category);
  if (category) line.category = category;
  const store = cleanText(item.store);
  if (store) line.store = store;
  if (note) line.note = note;
  const url = cleanText(item.url);
  if (url) line.url = url;
  return line;
}

async function activeProjectFor(
  userId: string,
  input: Record<string, unknown>,
  context?: ToolExecutionContext
): Promise<string | undefined> {
  if (typeof input.projectId === 'string' && input.projectId) return input.projectId;
  const conversationId = context?.conversationId;
  if (!conversationId || !OBJECT_ID_PATTERN.test(conversationId)) return undefined;
  const conversation = await conversationService.getConversation(userId, conversationId);
  return conversation?.projectId ?? undefined;
}

/**
 * Resolves where `add_shopping_items` writes when no task is named: the default list, or a
 * new "Groceries" list in the active project (falling back to the user's default project when
 * they cannot add tasks to the active one).
 */
export async function resolveDefaultShoppingList(
  userId: string,
  projectId?: string
): Promise<{ taskId: string; title: string; created: boolean }> {
  const existing = await taskService.findDefaultShoppingList(userId);
  if (existing) return { taskId: existing._id, title: existing.title, created: false };

  const create = (projectIdForList?: string) =>
    taskService.createTask(
      userId,
      {
        title: DEFAULT_SHOPPING_LIST_TITLE,
        kind: 'shopping',
        ...(projectIdForList ? { projectId: projectIdForList } : {}),
      },
      'ai'
    );

  let task;
  try {
    task = await create(projectId);
  } catch (error) {
    const denied = error instanceof HttpError && (error.statusCode === 403 || error.statusCode === 404);
    if (!projectId || !denied) throw error;
    task = await create(undefined);
  }
  return { taskId: String(task._id), title: String(task.title), created: true };
}

interface CompactLine {
  lineId: string;
  description: string;
  quantity: number;
  unit?: string;
  category?: string;
  store?: string;
  status?: ItemStatus;
  estimate?: number;
  actual?: number;
  note?: string;
  assigneeId?: string;
  subtaskPath?: string[];
  /** Where it is at the store asked about: "Aisle 24 · Roofing · bay B4". */
  location?: string;
}

function compactLine(line: Record<string, unknown>, subtaskPath: string[], showStatus: boolean): CompactLine {
  const compact: CompactLine = {
    lineId: String(line._id),
    description: String(line.description ?? ''),
    quantity: Number(line.quantity) || 0,
  };
  if (typeof line.unit === 'string' && line.unit) compact.unit = line.unit;
  if (typeof line.category === 'string' && line.category) compact.category = line.category;
  if (typeof line.store === 'string' && line.store) compact.store = line.store;
  if (showStatus) compact.status = (line.status as ItemStatus | undefined) ?? 'needed';
  const estimate = Number(line.unitPrice);
  if (Number.isFinite(estimate) && estimate > 0) compact.estimate = estimate;
  const actual = Number(line.actualUnitPrice);
  if (line.actualUnitPrice != null && Number.isFinite(actual)) compact.actual = actual;
  if (typeof line.note === 'string' && line.note) compact.note = line.note;
  if (typeof line.assigneeId === 'string' && line.assigneeId) compact.assigneeId = line.assigneeId;
  if (subtaskPath.length > 0) compact.subtaskPath = subtaskPath;
  return compact;
}

function collectLines(
  owner: Record<string, unknown>,
  path: string[],
  keep: (line: Record<string, unknown>) => boolean,
  showStatus: boolean,
  out: CompactLine[]
) {
  const materials = Array.isArray(owner.materials) ? (owner.materials as Array<Record<string, unknown>>) : [];
  for (const line of materials) {
    if (keep(line)) out.push(compactLine(line, path, showStatus));
  }
  const subtasks = Array.isArray(owner.subtasks) ? (owner.subtasks as Array<Record<string, unknown>>) : [];
  for (const subtask of subtasks) {
    collectLines(subtask, [...path, String(subtask._id)], keep, showStatus, out);
  }
}

function sortLines(lines: CompactLine[]): CompactLine[] {
  return lines.sort(
    (a, b) =>
      (a.category ?? '￿').localeCompare(b.category ?? '￿') ||
      a.description.localeCompare(b.description)
  );
}

/** Walking order first (categories the store does not know after), then aisle, then name. */
function sortByWalkingOrder(lines: CompactLine[], categoryOrder: readonly string[]): CompactLine[] {
  const rank = new Map(categoryOrder.map((category, index) => [category.toLowerCase(), index]));
  const aisle = (line: CompactLine) => {
    const match = /aisle (\d+)/i.exec(line.location ?? '');
    return match ? Number(match[1]) : Number.POSITIVE_INFINITY;
  };
  return lines.sort(
    (a, b) =>
      (rank.get((a.category ?? '').toLowerCase()) ?? categoryOrder.length) -
        (rank.get((b.category ?? '').toLowerCase()) ?? categoryOrder.length) ||
      aisle(a) - aisle(b) ||
      a.description.localeCompare(b.description)
  );
}

function compactAdded(line: Record<string, unknown> | undefined, lineId: string) {
  if (!line) return { lineId };
  const compact = compactLine(line, [], false);
  return compact;
}

function findLine(task: Record<string, unknown>, subtaskPath: string[], lineId: string) {
  let owner: Record<string, unknown> | undefined = task;
  for (const id of subtaskPath) {
    const subtasks: Array<Record<string, unknown>> = Array.isArray(owner?.subtasks)
      ? (owner!.subtasks as Array<Record<string, unknown>>)
      : [];
    owner = subtasks.find((subtask) => String(subtask._id) === id);
    if (!owner) return undefined;
  }
  const materials = Array.isArray(owner.materials) ? (owner.materials as Array<Record<string, unknown>>) : [];
  return materials.find((line) => String(line._id) === lineId);
}

async function addLines(
  userId: string,
  taskId: string,
  subtaskPath: string[],
  lines: MaterialLineInput[]
): Promise<{ title: string; added: Array<ReturnType<typeof compactAdded>> }> {
  const added: Array<ReturnType<typeof compactAdded>> = [];
  let title = '';
  for (const line of lines) {
    const result = await taskService.addMaterial(userId, taskId, subtaskPath, line, 'ai');
    if (!result) throw new HttpError(404, 'Task not found');
    const task = result.task as unknown as Record<string, unknown>;
    title = String(task.title ?? '');
    added.push(compactAdded(findLine(task, subtaskPath, result.lineId), result.lineId));
  }
  return { title, added };
}

export const shoppingToolDefinitions: ToolDefinition[] = [
  {
    name: 'add_shopping_items',
    description:
      'Add items to a shopping list one by one (safe while others shop). Without taskId the items go to the user\'s default shopping list (created as "Groceries" if they have none). items may be free text like "2 kg apples, milk x2, eggs".',
    parameters: {
      type: 'object',
      properties: {
        taskId: {
          type: 'string',
          description: 'Shopping list (task) id from a previous tool result. Omit to use the default list.',
        },
        subtaskPath: {
          type: 'array',
          items: { type: 'string' },
          description: 'Subtask ids, to add to a subtask\'s materials',
        },
        projectId: {
          type: 'string',
          description: 'Project for a new default list if one has to be created. Usually omit.',
        },
        items: {
          description: 'Free text ("2 kg apples, milk x2, eggs") or an array of items',
          anyOf: [{ type: 'string' }, { type: 'array', items: itemJsonSchema }],
        },
      },
      required: ['items'],
    },
    zodShape: {
      taskId: objectIdSchema.optional().describe('Shopping list (task) id; omit for the default list'),
      subtaskPath: z.array(objectIdSchema).optional().describe('Subtask path ids'),
      projectId: objectIdSchema.optional().describe('Project for a newly created default list'),
      items: z
        .union([
          z.string().trim().min(1),
          z.array(z.union([z.string().trim().min(1), shoppingItemSchema])).min(1),
        ])
        .describe('Free text or an array of items'),
    },
    async execute(userId, input, context) {
      const items = itemsFromToolInput(input.items);
      if (items.length === 0) return err('No items to add');
      const subtaskPath = (input.subtaskPath as string[] | undefined) ?? [];

      let taskId = input.taskId as string | undefined;
      let created = false;
      if (taskId) {
        await taskService.assertTaskAccess(userId, taskId, 'editor');
      } else {
        if (subtaskPath.length > 0) return err('subtaskPath needs a taskId');
        const resolved = await resolveDefaultShoppingList(
          userId,
          await activeProjectFor(userId, input, context)
        );
        taskId = resolved.taskId;
        created = resolved.created;
      }

      const { title, added } = await addLines(
        userId,
        taskId,
        subtaskPath,
        items.map((item) => toLineInput(item))
      );
      return ok(
        JSON.stringify({ taskId, title, ...(created ? { createdList: true } : {}), added }, null, 2)
      );
    },
  },
  {
    name: 'update_shopping_item',
    description:
      'Change one shopping item: check it off (status "purchased"), mark it on hand or skipped, record the actual price, edit quantity, unit, category, store or note, or say who is picking it up (assigneeId: a user who can see the list; null clears it). Use lineId from get_shopping_list.',
    parameters: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'Shopping list (task) id' },
        lineId: { type: 'string', description: 'Item id (lineId from get_shopping_list)' },
        subtaskPath: { type: 'array', items: { type: 'string' }, description: 'Subtask ids when the item is on a subtask' },
        status: { type: 'string', enum: [...ITEM_STATUSES] },
        actualUnitPrice: { type: 'number', minimum: 0, nullable: true, description: 'What it really cost per unit' },
        description: { type: 'string' },
        quantity: { type: 'number', minimum: 0 },
        unit: { type: 'string', nullable: true },
        unitPrice: { type: 'number', minimum: 0, description: 'Estimated price per unit' },
        category: { type: 'string', nullable: true },
        store: { type: 'string', nullable: true },
        note: { type: 'string', nullable: true },
        assigneeId: { type: 'string', nullable: true, description: 'User id of who is picking it up; null clears it' },
      },
      required: ['taskId', 'lineId'],
    },
    zodShape: {
      taskId: objectIdSchema.describe('Shopping list (task) id'),
      lineId: objectIdSchema.describe('Item id'),
      subtaskPath: z.array(objectIdSchema).optional(),
      status: itemStatusSchema.optional(),
      actualUnitPrice: z.number().min(0).nullable().optional(),
      description: z.string().trim().min(1).max(MATERIAL_TEXT_LIMITS.description).optional(),
      quantity: z.number().min(0).optional(),
      unit: z.string().trim().max(MATERIAL_TEXT_LIMITS.unit).nullable().optional(),
      unitPrice: z.number().min(0).optional(),
      category: z.string().trim().max(MATERIAL_TEXT_LIMITS.category).nullable().optional(),
      store: z.string().trim().max(MATERIAL_TEXT_LIMITS.store).nullable().optional(),
      note: z.string().trim().max(MATERIAL_TEXT_LIMITS.note).nullable().optional(),
      assigneeId: objectIdSchema.nullable().optional(),
    },
    async execute(userId, input) {
      const { taskId, lineId, subtaskPath, ...patch } = input as Record<string, unknown> & {
        taskId: string;
        lineId: string;
        subtaskPath?: string[];
      };
      if (typeof patch.unit === 'string') patch.unit = normalizeUnit(patch.unit) ?? patch.unit;
      const result = await taskService.updateMaterial(
        userId,
        taskId,
        subtaskPath ?? [],
        lineId,
        patch as Parameters<typeof taskService.updateMaterial>[4],
        'ai'
      );
      if (!result) return err('Task not found');
      const task = result.task as unknown as Record<string, unknown>;
      const line = findLine(task, subtaskPath ?? [], lineId);
      return ok(
        JSON.stringify(
          { taskId, title: task.title, item: line ? compactLine(line, subtaskPath ?? [], true) : { lineId } },
          null,
          2
        )
      );
    },
  },
  {
    name: 'get_shopping_list',
    description:
      'Compact list of shopping items. scope "task" = one list (id = task id), "project" = every open task in a project (id = project id), "all" = everything open the user can see. Defaults to items still needed.',
    parameters: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['task', 'project', 'all'], description: 'Default "task" when id is given, else "all"' },
        id: { type: 'string', description: 'Task id (scope task) or project id (scope project)' },
        store: { type: 'string', description: 'Only items for this store' },
        status: {
          type: 'string',
          enum: [...ITEM_STATUSES, 'any'],
          description: 'Default "needed"',
        },
      },
    },
    zodShape: {
      scope: z.enum(['task', 'project', 'all']).optional(),
      id: objectIdSchema.optional().describe('Task id or project id'),
      store: z.string().trim().min(1).max(MATERIAL_TEXT_LIMITS.store).optional(),
      status: z.union([itemStatusSchema, z.literal('any')]).optional(),
    },
    async execute(userId, input, context) {
      const id = input.id as string | undefined;
      const scope = (input.scope as string | undefined) ?? (id ? 'task' : 'all');
      if (scope !== 'all' && !id) return err(`scope "${scope}" needs an id`);
      const status = (input.status as string | undefined) ?? 'needed';
      const store = (input.store as string | undefined)?.toLowerCase();

      let tasks: Array<Record<string, unknown>>;
      if (scope === 'task') {
        const task = await taskService.getTask(userId, id!, context?.conversationId);
        if (!task) return err('Task not found');
        tasks = [task as unknown as Record<string, unknown>];
      } else {
        tasks = await taskService.listTasks(userId, {
          status: OPEN_TASK_STATUSES as Array<'todo' | 'in_progress'>,
          ...(scope === 'project' ? { projectId: id } : {}),
        });
      }

      const keep = (line: Record<string, unknown>) => {
        const lineStatus = (line.status as string | undefined) ?? 'needed';
        if (status !== 'any' && lineStatus !== status) return false;
        if (store && String(line.store ?? '').toLowerCase() !== store) return false;
        return true;
      };

      // With a store: the store's records (walking order, remembered spots), matched by name.
      const knownStores = store
        ? (await storeService.listAccessibleStores(userId)).filter((candidate) => storeNameKey(candidate.name) === storeNameKey(store))
        : [];

      let remaining = LIST_ITEM_LIMIT;
      let truncated = false;
      let count = 0;
      const lists: Array<Record<string, unknown>> = [];
      for (const task of tasks) {
        const lines: CompactLine[] = [];
        collectLines(task, [], keep, status === 'any', lines);
        if (lines.length === 0 && scope !== 'task') continue;
        count += lines.length;
        const taskProjects = new Set(
          (Array.isArray(task.projectIds) ? task.projectIds : [task.projectId]).filter(Boolean).map(String)
        );
        const storeRecord =
          knownStores.find((candidate) => candidate.projectId && taskProjects.has(candidate.projectId)) ??
          knownStores.find((candidate) => !candidate.projectId) ??
          knownStores[0];
        if (storeRecord) {
          const spots = await storeService.locationsByKey(
            storeRecord._id,
            lines.map((line) => itemKeyOf(line.description))
          );
          for (const line of lines) {
            const spot = spots.get(itemKeyOf(line.description));
            const text = spot ? describeLocation(spot) : '';
            if (text) line.location = text;
          }
          sortByWalkingOrder(lines, storeRecord.categoryOrder);
        }
        const shown = (storeRecord ? lines : sortLines(lines)).slice(0, Math.max(0, remaining));
        if (shown.length < lines.length) truncated = true;
        remaining -= shown.length;
        lists.push({
          taskId: String(task._id),
          title: task.title,
          ...(task.kind === 'shopping' ? { kind: 'shopping' } : {}),
          items: shown,
        });
      }

      return ok(
        JSON.stringify(
          {
            scope,
            status,
            ...(store ? { store: input.store } : {}),
            count,
            ...(truncated ? { truncated: true } : {}),
            lists,
          },
          null,
          2
        )
      );
    },
  },
  {
    name: 'where_is',
    description:
      'Where an item is in a store, as remembered from earlier trips ("aisle 24, Roofing, bay B4"). Without store, every store that has a spot for it.',
    parameters: {
      type: 'object',
      properties: {
        item: { type: 'string', description: 'What to find, e.g. "roofing nails"' },
        store: { type: 'string', description: 'Store name, e.g. "Home Depot"' },
      },
      required: ['item'],
    },
    zodShape: {
      item: z.string().trim().min(1).max(MATERIAL_TEXT_LIMITS.description),
      store: z.string().trim().min(1).max(MATERIAL_TEXT_LIMITS.store).optional(),
    },
    async execute(userId, input) {
      const item = String(input.item ?? '').trim();
      const storeName = typeof input.store === 'string' ? input.store.trim() : '';
      const all = await storeService.listAccessibleStores(userId);
      const wanted = storeNameKey(storeName);
      let stores = all;
      if (wanted) {
        const exact = all.filter((store) => storeNameKey(store.name) === wanted);
        stores = exact.length > 0 ? exact : all.filter((store) => storeNameKey(store.name).includes(wanted));
        if (stores.length === 0) {
          return ok(
            JSON.stringify({
              item,
              store: storeName,
              found: [],
              message: `No store called "${storeName}" yet.`,
              knownStores: all.map((store) => store.name).slice(0, 20),
            })
          );
        }
      }
      if (stores.length === 0) return ok(JSON.stringify({ item, found: [], message: 'No stores saved yet.' }));
      const byId = new Map(stores.map((store) => [store._id, store]));
      const key = itemKeyOf(item);
      let spots = await storeLocationDocs().find({ storeId: { $in: [...byId.keys()] }, itemKey: key });
      if (spots.length === 0) {
        // "nails" finds "roofing nails 1-1/4" and the other way round.
        const candidates = await storeLocationDocs().find({ storeId: { $in: [...byId.keys()] } });
        spots = candidates.filter((spot) => spot.itemKey.includes(key) || key.includes(spot.itemKey));
      }
      const found = spots.slice(0, 20).map((spot) => ({
        store: byId.get(spot.storeId)?.name,
        storeId: spot.storeId,
        item: spot.description,
        location: describeLocation(spot),
        ...(spot.aisle ? { aisle: spot.aisle } : {}),
        ...(spot.section ? { section: spot.section } : {}),
        ...(spot.bay ? { bay: spot.bay } : {}),
        ...(spot.note ? { note: spot.note } : {}),
        ...(spot.photoId ? { hasPhoto: true } : {}),
        updatedAt: new Date(spot.updatedAt).toISOString(),
      }));
      return ok(
        JSON.stringify(
          {
            item,
            ...(storeName ? { store: storeName } : {}),
            found,
            ...(found.length === 0
              ? { message: `Nobody has recorded where ${item} is${storeName ? ` at ${storeName}` : ''} yet.` }
              : {}),
          },
          null,
          2
        )
      );
    },
  },
  {
    name: 'plan_materials',
    description:
      'Propose a materials / shopping list for a task (e.g. "what do I need to fix the roof?"). You work out the items with rough quantities and estimated unit prices; nothing is added until the user approves. Every line is marked as an AI estimate.',
    parameters: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'Task id from a previous tool result' },
        subtaskPath: { type: 'array', items: { type: 'string' }, description: 'Subtask ids to plan for a subtask' },
        items: {
          type: 'array',
          description: 'Proposed materials. quantity and unitPrice are rough estimates.',
          items: { ...itemJsonSchema, required: ['description', 'quantity'] },
        },
      },
      required: ['taskId', 'items'],
    },
    zodShape: {
      taskId: objectIdSchema.describe('Task id'),
      subtaskPath: z.array(objectIdSchema).optional(),
      items: z.array(planItemSchema).min(1).max(100).describe('Proposed materials (estimates)'),
    },
    async execute(userId, input) {
      const taskId = String(input.taskId);
      const subtaskPath = (input.subtaskPath as string[] | undefined) ?? [];
      await taskService.assertTaskAccess(userId, taskId, 'editor');
      const items = input.items as Array<z.infer<typeof planItemSchema>>;
      const { title, added } = await addLines(
        userId,
        taskId,
        subtaskPath,
        items.map((item) => toLineInput(item, PLAN_ESTIMATE_NOTE))
      );
      const estimateTotal = items.reduce((sum, item) => sum + item.quantity * (item.unitPrice ?? 0), 0);
      return ok(
        JSON.stringify(
          {
            taskId,
            title,
            added,
            estimateTotal: Math.round(estimateTotal * 100) / 100,
            note: 'Quantities and prices are rough AI estimates; check them before buying.',
          },
          null,
          2
        )
      );
    },
  },
  {
    name: 'read_photo',
    description:
      'Read one of the user\'s task photos with the vision model and PROPOSE shopping changes from it: mode "items" (a handwritten list, whiteboard or guide page → items to add), "receipt" (→ actual prices for the list\'s purchased items) or "shelf_tag" (→ price, aisle/bay). Writes nothing: show the user what was read, then apply only what they confirm with add_shopping_items / update_shopping_item. Give attachmentId, or taskId to use that task\'s newest matching photo.',
    parameters: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: [...PHOTO_READ_MODES] },
        attachmentId: { type: 'string', description: 'Photo id' },
        taskId: {
          type: 'string',
          description: 'Shopping list (task) id: the list to propose for, and where to find the newest photo when attachmentId is omitted',
        },
      },
      required: ['mode'],
    },
    zodShape: {
      mode: z.enum(PHOTO_READ_MODES).describe('items | receipt | shelf_tag'),
      attachmentId: objectIdSchema.optional().describe('Photo id'),
      taskId: objectIdSchema.optional().describe('Shopping list (task) id'),
    },
    async execute(userId, input) {
      const mode = input.mode as PhotoReadMode;
      const taskId = input.taskId as string | undefined;
      let attachmentId = input.attachmentId as string | undefined;
      if (!attachmentId) {
        if (!taskId) return err('Give attachmentId or taskId');
        attachmentId = await newestPhotoFor(userId, taskId, mode);
        if (!attachmentId) return err(`No ${mode === 'receipt' ? 'receipt ' : ''}photo on that task`);
      }
      const proposal = await photoVisionService.read(userId, attachmentId, mode, taskId ? { taskId } : {});
      return ok(
        JSON.stringify(
          {
            proposal,
            note:
              'Nothing was written. Show the user what was read and ask which to keep. Apply items with add_shopping_items (taskId above) and prices with update_shopping_item (actualUnitPrice, lineId, subtaskPath).',
          },
          null,
          2
        )
      );
    },
  },
];

/** Photo roles to look in, best first, when read_photo is given a task instead of a photo. */
const PHOTO_ROLES_FOR_MODE: Record<PhotoReadMode, string[]> = {
  items: ['reference', 'general'],
  receipt: ['receipt'],
  shelf_tag: ['location', 'purchased', 'reference', 'general'],
};

async function newestPhotoFor(userId: string, taskId: string, mode: PhotoReadMode): Promise<string | undefined> {
  await taskService.assertTaskAccess(userId, taskId, 'viewer');
  const photos = await attachmentDocs().find({ taskId }, { sort: { createdAt: -1 } });
  for (const role of PHOTO_ROLES_FOR_MODE[mode]) {
    const photo = photos.find((candidate) => candidate.role === role);
    if (photo) return String(photo._id);
  }
  return undefined;
}

/** Status words small models use for a check-off, mapped to item statuses. */
const STATUS_ALIASES: Record<string, ItemStatus> = {
  needed: 'needed', need: 'needed', todo: 'needed', unchecked: 'needed', open: 'needed',
  purchased: 'purchased', bought: 'purchased', buy: 'purchased', got: 'purchased',
  done: 'purchased', checked: 'purchased', complete: 'purchased', completed: 'purchased',
  on_hand: 'on_hand', 'on hand': 'on_hand', have: 'on_hand', 'have it': 'on_hand', in_stock: 'on_hand',
  skipped: 'skipped', skip: 'skipped', 'out of stock': 'skipped', unavailable: 'skipped',
};

function toNumber(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const cleaned = value.trim().replace(/^[$€£]/, '').replace(',', '.');
  if (!cleaned) return undefined;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : value;
}

function normalizeItemObject(entry: unknown): unknown {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
  const item = { ...(entry as Record<string, unknown>) };
  for (const alias of ['name', 'item', 'title', 'text']) {
    if (!item.description && typeof item[alias] === 'string') {
      item.description = item[alias];
      delete item[alias];
    }
  }
  if (item.quantity === undefined && item.qty !== undefined) {
    item.quantity = item.qty;
    delete item.qty;
  }
  if (item.unitPrice === undefined && item.price !== undefined) {
    item.unitPrice = item.price;
    delete item.price;
  }
  for (const key of ['quantity', 'unitPrice']) {
    if (key in item) item[key] = toNumber(item[key]);
    if (item[key] === undefined || item[key] === null) delete item[key];
  }
  for (const key of ['unit', 'category', 'store', 'note', 'url']) {
    if (item[key] === '' || item[key] === null) delete item[key];
  }
  return item;
}

function parseJsonArray(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (!trimmed.startsWith('[')) return value;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return Array.isArray(parsed) ? parsed : value;
  } catch {
    return value;
  }
}

/**
 * Argument repair for the shopping tools, for small local models that emit tool calls as text
 * (parseTextToolCall.ts) or bend the schema: aliases for field names, items sent as a JSON
 * string or a single item, numbers sent as strings, and status words like "bought".
 */
export function normalizeShoppingToolArgs(name: string, args: Record<string, unknown>): Record<string, unknown> {
  const normalized = { ...args };
  if (name === 'add_shopping_items' || name === 'plan_materials') {
    const aliases = name === 'add_shopping_items' ? ['item', 'list', 'text', 'materials'] : ['materials', 'item'];
    for (const alias of aliases) {
      if (normalized.items === undefined && normalized[alias] !== undefined) {
        normalized.items = normalized[alias];
        delete normalized[alias];
      }
    }
    normalized.items = parseJsonArray(normalized.items);
    if (normalized.items && typeof normalized.items === 'object' && !Array.isArray(normalized.items)) {
      normalized.items = [normalized.items];
    }
    if (Array.isArray(normalized.items)) {
      normalized.items = normalized.items.map(normalizeItemObject);
    }
    if (name === 'plan_materials' && Array.isArray(normalized.items)) {
      normalized.items = (normalized.items as unknown[]).flatMap((entry) =>
        typeof entry === 'string' ? itemsFromToolInput(entry) : [entry]
      );
    }
    if (name === 'plan_materials' && typeof normalized.items === 'string') {
      normalized.items = itemsFromToolInput(normalized.items);
    }
  }

  if (name === 'update_shopping_item') {
    for (const alias of ['itemId', 'id', 'materialId', 'lineItemId', 'line_id']) {
      if (!normalized.lineId && typeof normalized[alias] === 'string') {
        normalized.lineId = normalized[alias];
        delete normalized[alias];
      }
    }
    if (normalized.actualUnitPrice === undefined && normalized.price !== undefined) {
      normalized.actualUnitPrice = normalized.price;
      delete normalized.price;
    }
    if (typeof normalized.status === 'string') {
      const key = normalized.status.trim().toLowerCase();
      normalized.status = STATUS_ALIASES[key] ?? STATUS_ALIASES[key.replace(/_/g, ' ')] ?? normalized.status;
    }
    if (normalized.purchased === true && normalized.status === undefined) {
      normalized.status = 'purchased';
      delete normalized.purchased;
    }
    for (const key of ['actualUnitPrice', 'quantity', 'unitPrice']) {
      if (key in normalized) normalized[key] = toNumber(normalized[key]);
      if (normalized[key] === undefined) delete normalized[key];
    }
  }

  if (name === 'where_is') {
    for (const alias of ['description', 'name', 'query', 'itemName']) {
      if (!normalized.item && typeof normalized[alias] === 'string') {
        normalized.item = normalized[alias];
        delete normalized[alias];
      }
    }
    if (!normalized.store && typeof normalized.storeName === 'string') {
      normalized.store = normalized.storeName;
      delete normalized.storeName;
    }
    if (normalized.store === '' || normalized.store === null) delete normalized.store;
  }

  if (name === 'get_shopping_list') {
    if (!normalized.id && typeof normalized.taskId === 'string' && normalized.taskId) {
      normalized.id = normalized.taskId;
      normalized.scope ??= 'task';
      delete normalized.taskId;
    }
    if (!normalized.id && typeof normalized.projectId === 'string' && normalized.projectId) {
      normalized.id = normalized.projectId;
      normalized.scope ??= 'project';
      delete normalized.projectId;
    }
    if (typeof normalized.status === 'string') {
      const key = normalized.status.trim().toLowerCase();
      normalized.status = key === 'all' ? 'any' : (STATUS_ALIASES[key] ?? normalized.status);
    }
    for (const key of ['id', 'store', 'scope', 'status']) {
      if (normalized[key] === '' || normalized[key] === null) delete normalized[key];
    }
  }

  if (name === 'read_photo') {
    for (const alias of ['photoId', 'photo_id', 'attachment_id', 'imageId', 'id']) {
      if (!normalized.attachmentId && typeof normalized[alias] === 'string') {
        normalized.attachmentId = normalized[alias];
        delete normalized[alias];
      }
    }
    if (typeof normalized.mode === 'string') {
      const key = normalized.mode.trim().toLowerCase().replace(/[\s-]+/g, '_');
      normalized.mode = isPhotoReadMode(key)
        ? key
        : /list|item|whiteboard|note/.test(key)
          ? 'items'
          : /receipt|price/.test(key)
            ? 'receipt'
            : /shelf|tag|label/.test(key)
              ? 'shelf_tag'
              : normalized.mode;
    }
    if (normalized.attachmentId === '' || normalized.attachmentId === null) delete normalized.attachmentId;
  }

  for (const key of ['taskId', 'projectId', 'lineId']) {
    if (normalized[key] === '' || normalized[key] === null) delete normalized[key];
  }
  if (Array.isArray(normalized.subtaskPath) && normalized.subtaskPath.length === 0) {
    delete normalized.subtaskPath;
  }
  return normalized;
}
