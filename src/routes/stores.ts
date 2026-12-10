/**
 * Stores and in-store locations (docs/Shopping_Plan.md §3.6, §5.6, Phase 4).
 *
 *   GET    /api/projects/:id/stores           project's stores (viewer)
 *   POST   /api/projects/:id/stores           add a store with details (editor)
 *   GET    /api/stores                        every store the user can see
 *   GET    /api/stores/:id                    one store (viewer)
 *   PATCH  /api/stores/:id                    name, address, notes, walking order (editor)
 *   DELETE /api/stores/:id                    store and its locations (editor)
 *   PUT    /api/stores/:id/here               "I'm here now": save a position (executor)
 *   DELETE /api/stores/:id/here               forget the position (executor)
 *   GET    /api/stores/:id/locations          remembered spots (viewer)
 *   GET    /api/stores/:id/locations/lookup?item=  one item's spot (viewer)
 *   PUT    /api/stores/:id/locations          record where an item is (executor)
 *   DELETE /api/stores/:id/locations?item=    forget it (executor)
 */

import { Router } from 'express';
import { z } from 'zod';
import { getUserId } from '../middleware/index.js';
import { validateBody } from '../middleware/validate.js';
import { serializeStore, storeService } from '../services/storeService.js';
import { STORE_TEXT_LIMITS } from '../types/store.js';

const geoSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});

const storeFields = {
  address: z.string().max(STORE_TEXT_LIMITS.address).nullable().optional(),
  notes: z.string().max(STORE_TEXT_LIMITS.notes).nullable().optional(),
  geo: geoSchema.nullable().optional(),
  categoryOrder: z.array(z.string().max(STORE_TEXT_LIMITS.category)).max(200).nullable().optional(),
};

const createStoreSchema = z.object({
  name: z.string().trim().min(1, 'name is required').max(STORE_TEXT_LIMITS.name),
  ...storeFields,
});

const updateStoreSchema = z.object({
  name: z.string().trim().min(1).max(STORE_TEXT_LIMITS.name).optional(),
  ...storeFields,
});

const hereSchema = geoSchema.extend({
  /** Metres, as the device reported; not stored. */
  accuracy: z.number().min(0).optional(),
});

const locationSchema = z.object({
  item: z.string().trim().min(1, 'item is required').max(500),
  aisle: z.string().max(STORE_TEXT_LIMITS.aisle).nullable().optional(),
  section: z.string().max(STORE_TEXT_LIMITS.section).nullable().optional(),
  bay: z.string().max(STORE_TEXT_LIMITS.bay).nullable().optional(),
  note: z.string().max(STORE_TEXT_LIMITS.note).nullable().optional(),
  photoId: z.string().max(64).nullable().optional(),
});

function itemQuery(query: unknown): string {
  const raw = (query as { item?: unknown }).item;
  return typeof raw === 'string' ? raw : '';
}

/** Mounted at /api/projects/:id/stores. */
export const projectStoresRouter = Router({ mergeParams: true });

projectStoresRouter.get('/', async (req, res, next) => {
  try {
    res.json(await storeService.listProjectStores(getUserId(req), String((req.params as { id?: string }).id)));
  } catch (error) {
    next(error);
  }
});

projectStoresRouter.post('/', validateBody(createStoreSchema), async (req, res, next) => {
  try {
    const store = await storeService.createProjectStore(
      getUserId(req),
      String((req.params as { id?: string }).id),
      req.body
    );
    res.status(201).json({ store });
  } catch (error) {
    next(error);
  }
});

/** Mounted at /api/stores. */
export const storesRouter = Router();

storesRouter.get('/', async (req, res, next) => {
  try {
    res.json({ stores: await storeService.listAccessibleStores(getUserId(req)) });
  } catch (error) {
    next(error);
  }
});

storesRouter.get('/:storeId', async (req, res, next) => {
  try {
    const { store, role } = await storeService.assertStoreAccess(getUserId(req), String(req.params.storeId));
    res.json({ store: serializeStore(store), role });
  } catch (error) {
    next(error);
  }
});

storesRouter.patch('/:storeId', validateBody(updateStoreSchema), async (req, res, next) => {
  try {
    res.json({ store: await storeService.updateStore(getUserId(req), String(req.params.storeId), req.body) });
  } catch (error) {
    next(error);
  }
});

storesRouter.delete('/:storeId', async (req, res, next) => {
  try {
    await storeService.deleteStore(getUserId(req), String(req.params.storeId));
    res.status(204).send();
  } catch (error) {
    next(error);
  }
});

storesRouter.put('/:storeId/here', validateBody(hereSchema), async (req, res, next) => {
  try {
    const { lat, lng } = req.body as { lat: number; lng: number };
    res.json({ store: await storeService.setHere(getUserId(req), String(req.params.storeId), { lat, lng }) });
  } catch (error) {
    next(error);
  }
});

storesRouter.delete('/:storeId/here', async (req, res, next) => {
  try {
    res.json({ store: await storeService.setHere(getUserId(req), String(req.params.storeId), null) });
  } catch (error) {
    next(error);
  }
});

storesRouter.get('/:storeId/locations', async (req, res, next) => {
  try {
    res.json({ locations: await storeService.listLocations(getUserId(req), String(req.params.storeId)) });
  } catch (error) {
    next(error);
  }
});

storesRouter.get('/:storeId/locations/lookup', async (req, res, next) => {
  try {
    const item = itemQuery(req.query);
    if (!item.trim()) {
      res.status(400).json({ error: 'item query parameter is required' });
      return;
    }
    res.json({ location: await storeService.getLocation(getUserId(req), String(req.params.storeId), item) });
  } catch (error) {
    next(error);
  }
});

storesRouter.put('/:storeId/locations', validateBody(locationSchema), async (req, res, next) => {
  try {
    res.json({ location: await storeService.upsertLocation(getUserId(req), String(req.params.storeId), req.body) });
  } catch (error) {
    next(error);
  }
});

storesRouter.delete('/:storeId/locations', async (req, res, next) => {
  try {
    const item = itemQuery(req.query);
    if (!item.trim()) {
      res.status(400).json({ error: 'item query parameter is required' });
      return;
    }
    const deleted = await storeService.deleteLocation(getUserId(req), String(req.params.storeId), item);
    if (!deleted) {
      res.status(404).json({ error: 'Location not found' });
      return;
    }
    res.status(204).send();
  } catch (error) {
    next(error);
  }
});
