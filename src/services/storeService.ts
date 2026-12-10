/**
 * Stores and where things are in them (docs/Shopping_Plan.md §3.6, §5.6, Phase 4).
 *
 * Stores belong to a project and follow its roles: viewers read, executors use them while
 * shopping (name a store on first use, "I'm here now", record where an item was), editors manage
 * them (rename, address, notes, walking order, delete). A store without a project belongs to the
 * user who made it, for lists that live outside any project.
 *
 * Material lines keep their free-text `store`; a Store is matched by name, case-insensitively,
 * within the task's projects. The walking order (`categoryOrder`) is learned from each finished
 * trip's check-off order unless someone has put it in order by hand.
 */

import { isValidObjectId } from 'mongoose';
import type { StoreDoc, StoreLocationDoc, TaskDoc } from '../data/documents.js';
import { roleAtLeast, type ProjectRole } from '../types/project.js';
import {
  canManageStores,
  canUseStores,
  itemKeyOf,
  STORE_TEXT_LIMITS,
  STORE_TRIP_HISTORY,
  storeNameKey,
  type SerializedStore,
  type SerializedStoreLocation,
  type StoreGeo,
} from '../types/store.js';
import { HttpError } from '../utils/httpError.js';
import { learnCategoryOrder, tripCategorySequence, type TripItemForOrder } from '../utils/walkingOrder.js';
import { projectService } from './projectService.js';

import { storeDocs, storeLocationDocs } from './storeCascade.js';

export { storeDocs, storeLocationDocs };

function iso(value: unknown): string {
  const date = value instanceof Date ? value : new Date(String(value ?? ''));
  return Number.isNaN(date.getTime()) ? new Date(0).toISOString() : date.toISOString();
}

function text(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim().replace(/\s+/g, ' ');
  return trimmed ? trimmed.slice(0, max) : undefined;
}

export function serializeStore(doc: StoreDoc): SerializedStore {
  const out: SerializedStore = {
    _id: String(doc._id),
    projectId: doc.projectId ? String(doc.projectId) : null,
    userId: String(doc.userId),
    name: doc.name,
    categoryOrder: Array.isArray(doc.categoryOrder) ? doc.categoryOrder.map(String) : [],
    categoryOrderManual: Boolean(doc.categoryOrderManual),
    tripCount: Array.isArray(doc.recentTrips) ? doc.recentTrips.length : 0,
    createdAt: iso(doc.createdAt),
    updatedAt: iso(doc.updatedAt),
  };
  if (doc.address) out.address = doc.address;
  if (doc.geo && Number.isFinite(doc.geo.lat) && Number.isFinite(doc.geo.lng)) {
    out.geo = { lat: Number(doc.geo.lat), lng: Number(doc.geo.lng) };
  }
  if (doc.notes) out.notes = doc.notes;
  return out;
}

export function serializeStoreLocation(doc: StoreLocationDoc): SerializedStoreLocation {
  const out: SerializedStoreLocation = {
    _id: String(doc._id),
    storeId: String(doc.storeId),
    itemKey: doc.itemKey,
    description: doc.description,
    updatedBy: String(doc.updatedBy),
    updatedAt: iso(doc.updatedAt),
  };
  for (const key of ['aisle', 'section', 'bay', 'note', 'photoId'] as const) {
    const value = doc[key];
    if (typeof value === 'string' && value) out[key] = value;
  }
  return out;
}

export interface StoreInput {
  name?: string;
  address?: string | null;
  notes?: string | null;
  geo?: StoreGeo | null;
  /** A hand-sorted walking order; null goes back to the learned one. */
  categoryOrder?: string[] | null;
}

export interface StoreLocationInput {
  /** The item's description; stored under its normalised key. */
  item: string;
  aisle?: string | null;
  section?: string | null;
  bay?: string | null;
  note?: string | null;
  photoId?: string | null;
}

function validGeo(geo: StoreGeo): StoreGeo {
  const lat = Number(geo.lat);
  const lng = Number(geo.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    throw new HttpError(400, 'Invalid position');
  }
  return { lat, lng };
}

function cleanOrder(order: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of order) {
    const category = text(raw, STORE_TEXT_LIMITS.category);
    if (!category || seen.has(category.toLowerCase())) continue;
    seen.add(category.toLowerCase());
    out.push(category);
  }
  return out.slice(0, 200);
}

function docProjectIds(task: Pick<TaskDoc, 'projectId' | 'projectIds'>): string[] {
  const ids = Array.isArray(task.projectIds) ? task.projectIds.map(String).filter(Boolean) : [];
  if (ids.length === 0 && task.projectId) ids.push(String(task.projectId));
  return [...new Set(ids)].filter((id) => isValidObjectId(id));
}

/** Where a task's stores live: its projects the user can see, or the user's own stores. */
export interface TaskStoreScope {
  /** Projects (readable by the user) whose stores this task sees; empty = personal stores. */
  projectIds: string[];
  /** The project a store named while shopping this list is created in (null = personal). */
  homeProjectId: string | null;
  /** The user's role where new stores go. */
  role: ProjectRole;
}

export class StoreService {
  /** The user's role on a store, or null when they cannot see it. */
  async roleOn(userId: string, store: StoreDoc): Promise<ProjectRole | null> {
    if (store.projectId) {
      const access = await projectService.getProjectAccess(userId, String(store.projectId));
      return access?.role ?? null;
    }
    return store.userId === userId ? 'owner' : null;
  }

  /** Loads a store the user can see; 404 otherwise, 403 below `minRole`. */
  async assertStoreAccess(
    userId: string,
    storeId: string,
    minRole: ProjectRole = 'viewer'
  ): Promise<{ store: StoreDoc; role: ProjectRole }> {
    if (!isValidObjectId(storeId)) throw new HttpError(404, 'Store not found');
    const store = await storeDocs().findById(storeId);
    if (!store) throw new HttpError(404, 'Store not found');
    const role = await this.roleOn(userId, store);
    if (!role) throw new HttpError(404, 'Store not found');
    if (!roleAtLeast(role, minRole)) throw new HttpError(403, 'Insufficient project permissions');
    return { store, role };
  }

  async listProjectStores(userId: string, projectId: string) {
    const { role } = await projectService.assertProjectAccess(userId, projectId, 'viewer');
    const stores = await storeDocs().find({ projectId }, { sort: { name: 1 } });
    return { role, stores: stores.map(serializeStore) };
  }

  /** Every store the user can see: their projects' and their own. */
  async listAccessibleStores(userId: string) {
    const roles = await projectService.listAccessibleProjectRoles(userId);
    const projectIds = [...roles.keys()];
    const stores = await storeDocs().find(
      projectIds.length > 0
        ? { $or: [{ projectId: { $in: projectIds } }, { userId, projectId: { $exists: false } }] }
        : { userId, projectId: { $exists: false } },
      { sort: { name: 1 } }
    );
    return stores
      .filter((store) => !store.projectId || roles.has(String(store.projectId)))
      .map((store) => ({
        ...serializeStore(store),
        role: store.projectId ? roles.get(String(store.projectId))!.role : ('owner' as ProjectRole),
        projectName: store.projectId ? roles.get(String(store.projectId))!.name : null,
      }));
  }

  private async findByName(projectId: string | null, userId: string, name: string): Promise<StoreDoc | null> {
    const nameKey = storeNameKey(name);
    return storeDocs().findOne(
      projectId ? { projectId, nameKey } : { userId, nameKey, projectId: { $exists: false } }
    );
  }

  private async insertStore(userId: string, projectId: string | null, input: StoreInput): Promise<StoreDoc> {
    const name = text(input.name, STORE_TEXT_LIMITS.name);
    if (!name) throw new HttpError(400, 'name is required');
    if (await this.findByName(projectId, userId, name)) {
      throw new HttpError(409, 'A store with that name already exists');
    }
    const doc: Record<string, unknown> = {
      userId,
      name,
      nameKey: storeNameKey(name),
      categoryOrder: [],
      categoryOrderManual: false,
      recentTrips: [],
    };
    if (projectId) doc.projectId = projectId;
    const address = text(input.address, STORE_TEXT_LIMITS.address);
    if (address) doc.address = address;
    const notes = text(input.notes, STORE_TEXT_LIMITS.notes);
    if (notes) doc.notes = notes;
    if (input.geo) doc.geo = validGeo(input.geo);
    if (input.categoryOrder && input.categoryOrder.length > 0) {
      doc.categoryOrder = cleanOrder(input.categoryOrder);
      doc.categoryOrderManual = true;
    }
    return storeDocs().create(doc);
  }

  /** POST /api/projects/:id/stores — editors add stores with their details. */
  async createProjectStore(userId: string, projectId: string, input: StoreInput) {
    await projectService.assertProjectAccess(userId, projectId, 'editor');
    return serializeStore(await this.insertStore(userId, projectId, input));
  }

  /** PATCH /api/stores/:id — editors only. */
  async updateStore(userId: string, storeId: string, input: StoreInput) {
    const { store } = await this.assertStoreAccess(userId, storeId, 'editor');
    const set: Record<string, unknown> = {};
    const unset: Record<string, ''> = {};
    if (input.name !== undefined) {
      const name = text(input.name, STORE_TEXT_LIMITS.name);
      if (!name) throw new HttpError(400, 'name is required');
      const clash = await this.findByName(store.projectId ? String(store.projectId) : null, store.userId, name);
      if (clash && String(clash._id) !== String(store._id)) {
        throw new HttpError(409, 'A store with that name already exists');
      }
      set.name = name;
      set.nameKey = storeNameKey(name);
    }
    for (const [key, max] of [
      ['address', STORE_TEXT_LIMITS.address],
      ['notes', STORE_TEXT_LIMITS.notes],
    ] as const) {
      if (input[key] === undefined) continue;
      const value = text(input[key], max);
      if (value) set[key] = value;
      else unset[key] = '';
    }
    if (input.geo !== undefined) {
      if (input.geo) set.geo = validGeo(input.geo);
      else unset.geo = '';
    }
    if (input.categoryOrder !== undefined) {
      if (input.categoryOrder === null) {
        set.categoryOrderManual = false;
        set.categoryOrder = learnCategoryOrder((store.recentTrips ?? []).map((trip) => trip.categories ?? []));
      } else {
        set.categoryOrder = cleanOrder(input.categoryOrder);
        set.categoryOrderManual = true;
      }
    }
    if (Object.keys(set).length === 0 && Object.keys(unset).length === 0) {
      throw new HttpError(400, 'Nothing to update');
    }
    const update: Record<string, unknown> = {};
    if (Object.keys(set).length > 0) update.$set = set;
    if (Object.keys(unset).length > 0) update.$unset = unset;
    const saved = await storeDocs().findByIdAndUpdate(String(store._id), update, { returnDocument: 'after' });
    if (!saved) throw new HttpError(404, 'Store not found');
    return serializeStore(saved);
  }

  /** DELETE /api/stores/:id — editors only; its remembered locations go with it. */
  async deleteStore(userId: string, storeId: string): Promise<void> {
    const { store } = await this.assertStoreAccess(userId, storeId, 'editor');
    await storeLocationDocs().deleteMany({ storeId: String(store._id) });
    await storeDocs().deleteOne({ _id: String(store._id) });
  }

  /** "I'm here now" (executor or better): the one time a position reaches the server. */
  async setHere(userId: string, storeId: string, geo: StoreGeo | null) {
    const { store } = await this.assertStoreAccess(userId, storeId, 'executor');
    const update = geo ? { $set: { geo: validGeo(geo) } } : { $unset: { geo: '' } };
    const saved = await storeDocs().findByIdAndUpdate(String(store._id), update, { returnDocument: 'after' });
    if (!saved) throw new HttpError(404, 'Store not found');
    return serializeStore(saved);
  }

  async listLocations(userId: string, storeId: string) {
    const { store } = await this.assertStoreAccess(userId, storeId, 'viewer');
    const locations = await storeLocationDocs().find({ storeId: String(store._id) }, { sort: { itemKey: 1 } });
    return locations.map(serializeStoreLocation);
  }

  async getLocation(userId: string, storeId: string, item: string) {
    const { store } = await this.assertStoreAccess(userId, storeId, 'viewer');
    const itemKey = itemKeyOf(item);
    if (!itemKey) throw new HttpError(400, 'item is required');
    const location = await storeLocationDocs().findOne({ storeId: String(store._id), itemKey });
    return location ? serializeStoreLocation(location) : null;
  }

  /** "Where was it?" — record or change where an item is (executor or better). */
  async upsertLocation(userId: string, storeId: string, input: StoreLocationInput) {
    const { store } = await this.assertStoreAccess(userId, storeId, 'executor');
    const description = text(input.item, 500);
    if (!description) throw new HttpError(400, 'item is required');
    const itemKey = itemKeyOf(description);
    const set: Record<string, unknown> = { description, updatedBy: userId };
    const unset: Record<string, ''> = {};
    for (const [key, max] of [
      ['aisle', STORE_TEXT_LIMITS.aisle],
      ['section', STORE_TEXT_LIMITS.section],
      ['bay', STORE_TEXT_LIMITS.bay],
      ['note', STORE_TEXT_LIMITS.note],
    ] as const) {
      if (input[key] === undefined) continue;
      const value = text(input[key], max);
      if (value) set[key] = value;
      else unset[key] = '';
    }
    if (input.photoId !== undefined) {
      if (input.photoId && isValidObjectId(input.photoId)) set.photoId = input.photoId;
      else if (input.photoId) throw new HttpError(400, 'Invalid photoId');
      else unset.photoId = '';
    }
    const filter = { storeId: String(store._id), itemKey };
    const existing = await storeLocationDocs().findOne(filter);
    let saved: StoreLocationDoc | null;
    if (existing) {
      const update: Record<string, unknown> = { $set: set };
      if (Object.keys(unset).length > 0) update.$unset = unset;
      saved = await storeLocationDocs().findByIdAndUpdate(String(existing._id), update, { returnDocument: 'after' });
    } else {
      saved = await storeLocationDocs().create({
        ...filter,
        ...(store.projectId ? { projectId: String(store.projectId) } : {}),
        userId,
        ...set,
      });
    }
    if (!saved) throw new HttpError(404, 'Location not found');
    return serializeStoreLocation(saved);
  }

  async deleteLocation(userId: string, storeId: string, item: string): Promise<boolean> {
    const { store } = await this.assertStoreAccess(userId, storeId, 'executor');
    const result = await storeLocationDocs().deleteOne({ storeId: String(store._id), itemKey: itemKeyOf(item) });
    return result.deleted > 0;
  }

  /**
   * Which stores a list sees. A task in projects sees those projects' stores (the ones the user
   * can read); a personal task sees the user's own stores.
   */
  async taskScope(userId: string, task: TaskDoc, taskRole: ProjectRole): Promise<TaskStoreScope> {
    const projectIds: string[] = [];
    let homeProjectId: string | null = null;
    let homeRole: ProjectRole | null = null;
    for (const projectId of docProjectIds(task)) {
      const access = await projectService.getProjectAccess(userId, projectId);
      if (!access) continue;
      projectIds.push(projectId);
      if (!homeRole || (roleAtLeast(access.role, homeRole) && access.role !== homeRole)) {
        homeProjectId = projectId;
        homeRole = access.role;
      }
    }
    if (projectIds.length === 0) return { projectIds, homeProjectId: null, role: taskRole };
    return { projectIds, homeProjectId, role: homeRole ?? taskRole };
  }

  private scopeFilter(userId: string, scope: TaskStoreScope): Record<string, unknown> {
    return scope.projectIds.length > 0
      ? { projectId: { $in: scope.projectIds } }
      : { userId, projectId: { $exists: false } };
  }

  async storesForScope(userId: string, scope: TaskStoreScope): Promise<StoreDoc[]> {
    return storeDocs().find(this.scopeFilter(userId, scope), { sort: { name: 1 } });
  }

  async findStoreForScope(userId: string, scope: TaskStoreScope, name: string): Promise<StoreDoc | null> {
    const nameKey = storeNameKey(name);
    if (!nameKey) return null;
    const matches = await storeDocs().find({ ...this.scopeFilter(userId, scope), nameKey });
    return matches.find((store) => String(store.projectId ?? '') === String(scope.homeProjectId ?? '')) ?? matches[0] ?? null;
  }

  /**
   * The store a list names, created on first use. Naming a store while shopping is something an
   * executor may do; everything else about a store is for editors.
   */
  async resolveStoreForScope(userId: string, scope: TaskStoreScope, name: string): Promise<{ store: StoreDoc; created: boolean }> {
    const existing = await this.findStoreForScope(userId, scope, name);
    if (existing) return { store: existing, created: false };
    if (!canUseStores(scope.role)) throw new HttpError(403, 'Insufficient project permissions');
    try {
      return { store: await this.insertStore(userId, scope.homeProjectId, { name }), created: true };
    } catch (err) {
      // Someone else named it at the same moment.
      if (err instanceof HttpError && err.statusCode === 409) {
        const raced = await this.findStoreForScope(userId, scope, name);
        if (raced) return { store: raced, created: false };
      }
      throw err;
    }
  }

  /**
   * After "Finish trip" at a named store: create the store on first use and fold the trip's
   * check-off order into its walking order. Never fails the trip.
   */
  async learnFromTrip(
    userId: string,
    scope: TaskStoreScope,
    storeName: string,
    items: readonly TripItemForOrder[],
    checkOffOrder: readonly string[],
    at: Date = new Date()
  ): Promise<SerializedStore | null> {
    try {
      const { store } = await this.resolveStoreForScope(userId, scope, storeName);
      const categories = tripCategorySequence(items, checkOffOrder);
      if (categories.length === 0) return serializeStore(store);
      const recentTrips = [...(store.recentTrips ?? []), { at, categories }].slice(-STORE_TRIP_HISTORY);
      const set: Record<string, unknown> = { recentTrips };
      if (!store.categoryOrderManual) {
        set.categoryOrder = learnCategoryOrder(recentTrips.map((trip) => trip.categories ?? []));
      }
      const saved = await storeDocs().findByIdAndUpdate(String(store._id), { $set: set }, { returnDocument: 'after' });
      return saved ? serializeStore(saved) : null;
    } catch (err) {
      if (err instanceof HttpError) return null;
      console.error('Could not learn walking order from a trip:', err);
      return null;
    }
  }

  /** Remembered locations for the given item keys at a store, keyed by item key. */
  async locationsByKey(storeId: string, itemKeys?: readonly string[]): Promise<Map<string, StoreLocationDoc>> {
    const filter: Record<string, unknown> = { storeId };
    if (itemKeys) filter.itemKey = { $in: [...new Set(itemKeys)] };
    const docs = await storeLocationDocs().find(filter);
    return new Map(docs.map((doc) => [doc.itemKey, doc]));
  }
}

/** "Aisle 24 · Roofing · bay B4" */
export function describeLocation(location: Pick<StoreLocationDoc, 'aisle' | 'section' | 'bay' | 'note'>): string {
  const parts: string[] = [];
  if (location.aisle) parts.push(`Aisle ${location.aisle}`);
  if (location.section) parts.push(location.section);
  if (location.bay) parts.push(`bay ${location.bay}`);
  if (location.note) parts.push(location.note);
  return parts.join(' · ');
}

export const storeService = new StoreService();
