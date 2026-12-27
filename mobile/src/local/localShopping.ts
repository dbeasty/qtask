/**
 * Shopping answered from the device's own database: the phone's side of the per-item material
 * routes, stores, usual items, suggestions and Finish trip (docs/Shopping_Plan.md §4, §5.6, §7).
 * The arithmetic and the rules are the server's own modules (materialLine, staples,
 * shoppingCadence, walkingOrder); what is here is the part the server does with its services.
 *
 * Items are changed one at a time, and the sync engine merges them per item, so two people
 * checking off the same list offline both keep their changes.
 */

import type {
  MaterialChangeResult,
  MaterialLineCreate,
  MaterialLinePatch,
  ShoppingContext,
  ShoppingStaple,
  Store,
  StoreLocation,
  StoreLocationInput,
  Task,
} from '@qtask/shared';
import type { Doc } from '@qtask/server/data/types';
import { roleAtLeast, type ProjectRole } from '@qtask/server/types/project';
import { canManageStores, canUseStores, itemKeyOf, STORE_TEXT_LIMITS, STORE_TRIP_HISTORY, storeNameKey } from '@qtask/server/types/store';
import {
  applyMaterialPatch,
  assigneeChangeNeedsEditor,
  EXECUTOR_MATERIAL_FIELDS,
  lineStatus,
  newMaterialLine,
  summarizeShoppingTrip,
} from '@qtask/server/utils/materialLine';
import { HttpError } from '@qtask/server/utils/httpError';
import { applyPercentComplete } from '@qtask/server/utils/percentComplete';
import { serializeTask } from '@qtask/server/utils/serialization';
import { cadenceSuggestions, purchaseHistory, type TripForCadence } from '@qtask/server/utils/shoppingCadence';
import { categoryFor } from '@qtask/server/utils/shoppingCategory';
import { normalizeStaples, serializeStaples, type StapleInput } from '@qtask/server/utils/staples';
import { learnCategoryOrder, tripCategorySequence } from '@qtask/server/utils/walkingOrder';
import { LocalApiError, done, findNode, loadTask, logActivity, me, ready, roleIn, taskProjectIds } from './access';
import { deletePhotosOfLine, keepPhotosOfFinishedLines } from './localPhotos';
import { withLock } from './lock';

type Line = Record<string, unknown>;
type Path = readonly string[] | undefined;

const TRIP_HISTORY_LIMIT = 60;
const SUGGESTION_LIMIT = 8;

/** The server's helpers throw HttpError; screens and the outbox read `status`. */
async function guard<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof HttpError) throw new LocalApiError(error.message, error.statusCode);
    throw error;
  }
}

/** Ids are plain strings on the phone. */
const withStringId = (doc: Line): Line => ({ ...doc, ...(doc._id !== undefined ? { _id: String(doc._id) } : {}) });

const toTask = (doc: Doc): Task => serializeTask(applyPercentComplete(doc as never) as unknown as Record<string, unknown>) as unknown as Task;

// --- items -------------------------------------------------------------------------------------

function linesOf(task: Doc, path: Path): Line[] {
  const node = findNode(task, path ?? []);
  if (!node) throw new LocalApiError('Subtask not found', 404);
  return Array.isArray(node.materials) ? [...(node.materials as Line[])] : [];
}

/** The task's fields after its items (or a subtask's) become `lines`: only what the change touches. */
function withLines(task: Doc, path: Path, lines: Line[]): { next: Doc; $set: Doc } {
  const stored = lines.map(withStringId);
  let draft: Doc;
  if (!path?.length) draft = { ...task, materials: stored };
  else {
    const replace = (nodes: Doc[], depth: number): Doc[] =>
      nodes.map((node) => {
        if (String(node._id) !== path[depth]) return node;
        return depth === path.length - 1
          ? { ...node, materials: stored }
          : { ...node, subtasks: replace((node.subtasks as Doc[]) ?? [], depth + 1) };
      });
    draft = { ...task, subtasks: replace((task.subtasks as Doc[]) ?? [], 0) };
  }
  const next = applyPercentComplete(draft as never) as unknown as Doc;
  const $set: Doc = { status: next.status, percentComplete: next.percentComplete };
  if (path?.length) $set.subtasks = next.subtasks;
  else $set.materials = stored;
  return { next, $set };
}

async function changeLines(
  taskId: string,
  path: Path,
  minRole: ProjectRole,
  mutate: (lines: Line[], task: Doc, role: ProjectRole) => { action: string; lineId: string; details: Record<string, unknown> },
  before?: (task: Doc) => Promise<void>,
): Promise<MaterialChangeResult> {
  return guard(() =>
    withLock(`task:${taskId}`, async () => {
      const store = await ready();
      const { task, role } = await loadTask(taskId, minRole);
      await before?.(task);
      const lines = linesOf(task, path).map((line) => ({ ...line }));
      const outcome = mutate(lines, task, role);
      const { $set } = withLines(task, path, lines);
      const updated = await store.collection('tasks').findByIdAndUpdate(taskId, { $set }, { returnDocument: 'after' });
      if (!updated) throw new LocalApiError('Task not found', 404);
      await logActivity(taskId, outcome.action, {
        ...(path?.length ? { path } : {}),
        lineId: outcome.lineId,
        ...outcome.details,
      });
      return done({ task: toTask(updated), lineId: outcome.lineId });
    }),
  );
}

export async function addMaterial(taskId: string, input: MaterialLineCreate, path?: Path): Promise<MaterialChangeResult> {
  const memory = await memoryOf(input.description);
  const filled = { ...input, quantity: input.quantity ?? 1, unitPrice: input.unitPrice ?? 0 } as Line;
  if (filled.unit === undefined && memory?.unit) filled.unit = memory.unit;
  if (!Number(filled.unitPrice) && Number(memory?.unitPrice) > 0) filled.unitPrice = Number(memory!.unitPrice);
  if (filled.store === undefined && memory?.store) filled.store = memory.store;
  if (filled.category === undefined && memory?.category) filled.category = memory.category;
  const result = await changeLines(taskId, path, 'editor', (lines, task) => {
    if (filled.category === undefined && task.kind === 'shopping') {
      const category = categoryFor(input.description);
      if (category) filled.category = category;
    }
    const line = newMaterialLine(filled as never, me()) as unknown as Line;
    lines.push(line);
    return { action: 'material.added', lineId: String(line._id), details: { description: line.description } };
  }, (task) => assertAssignable(task, (input as { assigneeId?: string | null }).assigneeId));
  // Only what the user said is remembered; prefilled values already are.
  await remember({ description: input.description, unit: input.unit, unitPrice: input.unitPrice, store: input.store, category: input.category });
  return done(result);
}

/**
 * The server's candidate rule, from what this device knows: someone other than yourself must be
 * the owner or a member of one of the task's projects here. Unknown projects count as nobody.
 */
async function assertAssignable(task: Doc, assigneeId: string | null | undefined): Promise<void> {
  const target = typeof assigneeId === 'string' ? assigneeId.trim() : '';
  if (!target || target === me()) return;
  const store = await ready();
  for (const pid of taskProjectIds(task)) {
    const project = await store.collection('projects').findById(pid);
    if (project && roleIn(project, target)) return;
  }
  throw new LocalApiError('Assignee must be someone who can see this list', 400);
}

export async function patchMaterial(taskId: string, lineId: string, patch: MaterialLinePatch, path?: Path): Promise<MaterialChangeResult> {
  const provided = Object.entries(patch).filter(([, v]) => v !== undefined).map(([k]) => k);
  if (!provided.length) throw new LocalApiError('Nothing to update', 400);
  const executorOnly = provided.every((k) => EXECUTOR_MATERIAL_FIELDS.has(k));
  let description = '';
  const result = await changeLines(taskId, path, executorOnly ? 'executor' : 'editor', (lines, _task, role) => {
    const line = lines.find((l) => String(l._id) === lineId);
    if (!line) throw new LocalApiError('Material line not found', 404);
    // The server's claim rule: executors claim for themselves or let go of their own claim.
    if (!roleAtLeast(role, 'editor') && assigneeChangeNeedsEditor(line.assigneeId, patch.assigneeId, me())) {
      throw new LocalApiError('Only editors can assign items to someone else', 403);
    }
    applyMaterialPatch(line, patch as never, me());
    description = String(line.description ?? '');
    return { action: 'material.updated', lineId, details: { description, ...patch } };
  }, (task) => assertAssignable(task, patch.assigneeId));
  const paid = patch.actualUnitPrice ?? undefined;
  await remember({
    description,
    unit: patch.unit,
    unitPrice: paid !== undefined && paid > 0 ? paid : patch.unitPrice,
    store: patch.store,
    category: patch.category,
  });
  return done(result);
}

export async function deleteMaterial(taskId: string, lineId: string, path?: Path): Promise<MaterialChangeResult> {
  const result = await changeLines(taskId, path, 'editor', (lines) => {
    const index = lines.findIndex((l) => String(l._id) === lineId);
    if (index < 0) throw new LocalApiError('Material line not found', 404);
    const [removed] = lines.splice(index, 1);
    return { action: 'material.removed', lineId, details: { description: removed?.description } };
  });
  await deletePhotosOfLine(taskId, lineId);
  return done(result);
}

// --- item memory (this device's own; never replicated) -------------------------------------------

interface Facts {
  description: string;
  unit?: string | null;
  unitPrice?: number | null;
  store?: string | null;
  category?: string | null;
  boughtAt?: Date;
}

async function memoryOf(description: string): Promise<Doc | null> {
  const itemKey = itemKeyOf(description ?? '');
  if (!itemKey) return null;
  return (await ready()).collection('itemMemories').findOne({ userId: me(), itemKey });
}

async function remember(facts: Facts): Promise<void> {
  const description = facts.description?.trim();
  if (!description) return;
  const $set: Doc = { description };
  const $unset: Doc = {};
  for (const key of ['unit', 'store', 'category'] as const) {
    const value = facts[key];
    if (value === null) $unset[key] = '';
    else if (typeof value === 'string' && value.trim()) $set[key] = value.trim();
  }
  if (Number(facts.unitPrice) > 0) $set.unitPrice = Number(facts.unitPrice);
  if (facts.boughtAt) $set.lastBoughtAt = facts.boughtAt;
  const store = await ready();
  await store
    .collection('itemMemories')
    .updateOne({ userId: me(), itemKey: itemKeyOf(description) }, { $set, ...(Object.keys($unset).length ? { $unset } : {}) }, { upsert: true });
}

// --- stores ------------------------------------------------------------------------------------

const iso = (v: unknown): string => {
  const d = v instanceof Date ? v : new Date(String(v ?? ''));
  return Number.isNaN(d.getTime()) ? new Date(0).toISOString() : d.toISOString();
};

function text(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim().replace(/\s+/g, ' ');
  return trimmed ? trimmed.slice(0, max) : undefined;
}

function toStore(doc: Doc): Store {
  const geo = doc.geo as { lat?: number; lng?: number } | undefined;
  return {
    _id: String(doc._id),
    projectId: doc.projectId ? String(doc.projectId) : null,
    userId: String(doc.userId),
    name: String(doc.name),
    categoryOrder: Array.isArray(doc.categoryOrder) ? doc.categoryOrder.map(String) : [],
    categoryOrderManual: Boolean(doc.categoryOrderManual),
    tripCount: Array.isArray(doc.recentTrips) ? doc.recentTrips.length : 0,
    ...(doc.address ? { address: String(doc.address) } : {}),
    ...(doc.notes ? { notes: String(doc.notes) } : {}),
    ...(geo && Number.isFinite(geo.lat) && Number.isFinite(geo.lng) ? { geo: { lat: Number(geo.lat), lng: Number(geo.lng) } } : {}),
    createdAt: iso(doc.createdAt),
    updatedAt: iso(doc.updatedAt),
  } as Store;
}

function toLocation(doc: Doc): StoreLocation {
  const out: Doc = {
    _id: String(doc._id),
    storeId: String(doc.storeId),
    itemKey: doc.itemKey,
    description: doc.description,
    updatedBy: String(doc.updatedBy),
    updatedAt: iso(doc.updatedAt),
  };
  for (const key of ['aisle', 'section', 'bay', 'note', 'photoId']) if (doc[key]) out[key] = doc[key];
  return out as unknown as StoreLocation;
}

interface Scope {
  projectIds: string[];
  homeProjectId: string | null;
  role: ProjectRole;
}

/** Whose stores a list sees: its projects', or the user's own for a list outside any project. */
async function scopeOf(task: Doc, taskRole: ProjectRole): Promise<Scope> {
  const store = await ready();
  const scope: Scope = { projectIds: [], homeProjectId: null, role: taskRole };
  let homeRole: ProjectRole | null = null;
  for (const id of taskProjectIds(task)) {
    const project = await store.collection('projects').findById(id);
    const role = project ? roleIn(project, me()) : null;
    if (!role) continue;
    scope.projectIds.push(id);
    if (!homeRole || (role !== homeRole && roleAtLeast(role, homeRole))) {
      scope.homeProjectId = id;
      homeRole = role;
    }
  }
  return { ...scope, role: homeRole ?? taskRole };
}

const storesFilter = (scope: Scope): Doc =>
  scope.projectIds.length ? { projectId: { $in: scope.projectIds } } : { userId: me(), projectId: { $exists: false } };

async function resolveStore(scope: Scope, rawName: string): Promise<{ store: Doc; created: boolean }> {
  const name = text(rawName, STORE_TEXT_LIMITS.name);
  if (!name) throw new LocalApiError('name is required', 400);
  const stores = (await ready()).collection('stores');
  const nameKey = storeNameKey(name);
  return withLock('stores', async () => {
    const matches = await stores.find({ ...storesFilter(scope), nameKey }, { sort: { createdAt: 1 } });
    const found = matches.find((s) => String(s.projectId ?? '') === String(scope.homeProjectId ?? '')) ?? matches[0];
    if (found) return { store: found, created: false };
    if (!canUseStores(scope.role)) throw new LocalApiError('Insufficient project permissions', 403);
    const store = await stores.create({
      userId: me(),
      ...(scope.homeProjectId ? { projectId: scope.homeProjectId } : {}),
      name,
      nameKey,
      categoryOrder: [],
      categoryOrderManual: false,
      recentTrips: [],
    });
    return { store, created: true };
  });
}

async function loadStore(storeId: string, minRole: ProjectRole): Promise<Doc> {
  const store = await ready();
  const doc = await store.collection('stores').findById(storeId);
  let role: ProjectRole | null = null;
  if (doc?.projectId) {
    const project = await store.collection('projects').findById(String(doc.projectId));
    role = project ? roleIn(project, me()) : null;
  } else if (doc?.userId === me()) role = 'owner';
  if (!doc || !role) throw new LocalApiError('Store not found', 404);
  if (!roleAtLeast(role, minRole)) throw new LocalApiError('Insufficient project permissions', 403);
  return doc;
}

export async function resolveShoppingStore(taskId: string, name: string): Promise<{ store: Store; created: boolean }> {
  const { task, role } = await loadTask(taskId, 'executor');
  const { store, created } = await resolveStore(await scopeOf(task, role), name);
  return done({ store: toStore(store), created });
}

export async function setStoreHere(storeId: string, position: { lat: number; lng: number } | null): Promise<{ store: Store }> {
  await loadStore(storeId, 'executor');
  if (position && !(Math.abs(position.lat) <= 90 && Math.abs(position.lng) <= 180)) throw new LocalApiError('Invalid position', 400);
  const updated = await (await ready())
    .collection('stores')
    .findByIdAndUpdate(
      storeId,
      position ? { $set: { geo: { lat: position.lat, lng: position.lng } } } : { $unset: { geo: '' } },
      { returnDocument: 'after' },
    );
  if (!updated) throw new LocalApiError('Store not found', 404);
  return done({ store: toStore(updated) });
}

export async function getStoreLocations(storeId: string): Promise<{ locations: StoreLocation[] }> {
  await loadStore(storeId, 'viewer');
  const docs = await (await ready()).collection('storeLocations').find({ storeId }, { sort: { itemKey: 1 } });
  return { locations: docs.map(toLocation) };
}

export async function saveStoreLocation(storeId: string, input: StoreLocationInput): Promise<{ location: StoreLocation }> {
  const store = await loadStore(storeId, 'executor');
  const description = text(input.item, 500);
  if (!description) throw new LocalApiError('item is required', 400);
  const $set: Doc = { description, updatedBy: me() };
  const $unset: Doc = {};
  for (const key of ['aisle', 'section', 'bay', 'note'] as const) {
    if (input[key] === undefined) continue;
    const value = text(input[key], STORE_TEXT_LIMITS[key]);
    if (value) $set[key] = value;
    else $unset[key] = '';
  }
  if (input.photoId) $set.photoId = input.photoId;
  else if (input.photoId === null) $unset.photoId = '';
  const locations = (await ready()).collection('storeLocations');
  const filter = { storeId, itemKey: itemKeyOf(description) };
  const saved = await withLock(`spot:${storeId}`, async () => {
    const existing = await locations.findOne(filter);
    if (!existing) return locations.create({ ...filter, ...(store.projectId ? { projectId: String(store.projectId) } : {}), userId: me(), ...$set });
    return locations.findByIdAndUpdate(String(existing._id), { $set, ...(Object.keys($unset).length ? { $unset } : {}) }, { returnDocument: 'after' });
  });
  if (!saved) throw new LocalApiError('Location not found', 404);
  return done({ location: toLocation(saved) });
}

/** A finished trip at a named store teaches it the order its aisles were walked in. */
async function learnFromTrip(scope: Scope, name: string, trip: ReturnType<typeof summarizeShoppingTrip>): Promise<Store | null> {
  if (!canUseStores(scope.role)) return null;
  const { store } = await resolveStore(scope, name);
  const categories = tripCategorySequence(trip.items, trip.checkOffOrder);
  if (!categories.length) return toStore(store);
  const recentTrips = [
    ...((store.recentTrips as Array<{ at: Date; categories: string[] }> | undefined) ?? []),
    { at: new Date(), categories },
  ].slice(-STORE_TRIP_HISTORY);
  const updated = await (await ready()).collection('stores').findByIdAndUpdate(
    String(store._id),
    { $set: { recentTrips, ...(store.categoryOrderManual ? {} : { categoryOrder: learnCategoryOrder(recentTrips.map((t) => t.categories ?? [])) }) } },
    { returnDocument: 'after' },
  );
  return updated ? toStore(updated) : null;
}

// --- the list: context, usual items, finishing a trip --------------------------------------------

const neededKeys = (task: Doc, path: Path): Set<string> =>
  new Set(linesOf(task, path).filter((l) => lineStatus(l) === 'needed').map((l) => itemKeyOf(String(l.description ?? ''))));

export async function getShoppingContext(taskId: string, path?: Path): Promise<ShoppingContext> {
  const store = await ready();
  const { task, role } = await loadTask(taskId);
  const scope = await scopeOf(task, role);
  const stores = await store.collection('stores').find(storesFilter(scope), { sort: { name: 1 } });
  const canEdit = roleAtLeast(role, 'editor');
  let suggestions: ShoppingContext['suggestions'] = [];
  if (canEdit) {
    const trips = await store
      .collection('activities')
      .find({ taskId, action: 'shopping_trip' }, { sort: { createdAt: -1 }, limit: TRIP_HISTORY_LIMIT });
    const here = (path ?? []).join(',');
    const details = trips.map((t) => (t.details ?? {}) as TripForCadence & { path?: string[] }).filter((d) => (d.path ?? []).join(',') === here);
    const history = purchaseHistory(details);
    if (history.size) {
      const dismissed = new Map<string, Date>();
      for (const m of await store.collection('itemMemories').find({ userId: me(), itemKey: { $in: [...history.keys()] } })) {
        if (m.suggestionDismissedAt) dismissed.set(String(m.itemKey), new Date(m.suggestionDismissedAt as string));
      }
      suggestions = cadenceSuggestions(history, new Date(), { exclude: neededKeys(task, path), dismissed }).slice(0, SUGGESTION_LIMIT);
    }
  }
  return {
    taskId,
    role,
    stores: stores.map(toStore),
    storeProjectId: scope.homeProjectId,
    canUseStores: canUseStores(scope.role) && roleAtLeast(role, 'executor'),
    canManageStores: canManageStores(scope.role),
    suggestions,
    staples: serializeStaples(task.staples) as ShoppingStaple[],
    canEditStaples: canEdit,
  };
}

export async function setShoppingStaples(
  taskId: string,
  staples: Array<Omit<ShoppingStaple, '_id' | 'quantity'> & { _id?: string; quantity?: number }>,
): Promise<{ staples: ShoppingStaple[] }> {
  return withLock(`task:${taskId}`, async () => {
    await loadTask(taskId, 'editor');
    const next = normalizeStaples(staples as StapleInput[]).map(withStringId);
    await (await ready()).collection('tasks').updateOne({ _id: taskId }, { $set: { staples: next } });
    await logActivity(taskId, 'shopping.staples', { count: next.length });
    return done({ staples: serializeStaples(next) as ShoppingStaple[] });
  });
}

export async function addShoppingStaples(taskId: string, ids?: string[], path?: Path): Promise<{ task: Task; added: string[]; skipped: string[] }> {
  const { task } = await loadTask(taskId, 'editor');
  const wanted = serializeStaples(task.staples).filter((s) => !ids || ids.includes(s._id));
  const onList = neededKeys(task, path);
  const skipped = wanted.filter((s) => onList.has(itemKeyOf(s.description))).map((s) => s._id);
  const added: string[] = [];
  let latest = toTask(task);
  for (const s of wanted) {
    if (skipped.includes(s._id)) continue;
    const { _id: _id, ...item } = s;
    const result = await addMaterial(taskId, item, path);
    added.push(result.lineId);
    latest = result.task;
  }
  return { task: latest, added, skipped };
}

export async function dismissShoppingSuggestion(taskId: string, item: string): Promise<void> {
  await loadTask(taskId);
  const itemKey = itemKeyOf(item);
  if (!itemKey) throw new LocalApiError('item is required', 400);
  await (await ready())
    .collection('itemMemories')
    .updateOne({ userId: me(), itemKey }, { $set: { suggestionDismissedAt: new Date() }, $setOnInsert: { description: item.trim() } }, { upsert: true });
  await done(undefined);
}

/**
 * Whether this device can finish the trip itself. Finishing removes bought items from the list,
 * and over sync only editors may remove items, so an executor's trip is finished by the server.
 */
export async function canFinishTripHere(taskId: string): Promise<boolean> {
  return roleAtLeast((await loadTask(taskId, 'executor')).role, 'editor');
}

export async function finishShoppingTrip(taskId: string, input: { store?: string } = {}): Promise<{ task: Task; store: Store | null }> {
  return guard(() =>
    withLock(`task:${taskId}`, async () => {
      const store = await ready();
      const { task, role } = await loadTask(taskId, 'editor');
      const lines = linesOf(task, undefined);
      const trip = summarizeShoppingTrip(lines, me(), input.store);
      if (!trip.items.length && !trip.skipped.length) throw new LocalApiError('Nothing bought or skipped yet', 400);
      const finished = lines.filter((l) => ['purchased', 'skipped'].includes(lineStatus(l)));
      await keepPhotosOfFinishedLines(taskId, finished);
      const { $set } = withLines(task, undefined, lines.filter((l) => !finished.includes(l)));
      const updated = await store.collection('tasks').findByIdAndUpdate(taskId, { $set }, { returnDocument: 'after' });
      if (!updated) throw new LocalApiError('Task not found', 404);
      await logActivity(taskId, 'shopping_trip', { ...trip });
      for (const item of trip.items) {
        // Other people's purchases are their memory, not this user's.
        if (item.purchasedBy && item.purchasedBy !== me()) continue;
        await remember({
          description: item.description,
          unit: item.unit,
          unitPrice: item.actualUnitPrice ?? item.unitPrice,
          store: item.store ?? trip.store ?? undefined,
          category: item.category,
          boughtAt: new Date(item.purchasedAt ?? trip.finishedAt),
        });
      }
      const learned = trip.store ? await learnFromTrip(await scopeOf(task, role), trip.store, trip) : null;
      return done({ task: toTask(updated), store: learned });
    }),
  );
}
