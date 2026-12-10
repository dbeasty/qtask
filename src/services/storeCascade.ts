/**
 * Store collections and the cascade when their project goes away. Kept apart from
 * storeService so projectService can call it without an import cycle.
 */

import { collection } from '../data/index.js';
import type { StoreDoc, StoreLocationDoc } from '../data/documents.js';

export function storeDocs() {
  return collection<StoreDoc>('stores');
}

export function storeLocationDocs() {
  return collection<StoreLocationDoc>('storeLocations');
}

/** Removes the stores (and their remembered locations) of deleted projects. */
export async function deleteStoresForProjects(projectIds: readonly string[]): Promise<void> {
  if (projectIds.length === 0) return;
  await storeLocationDocs().deleteMany({ projectId: { $in: [...projectIds] } });
  await storeDocs().deleteMany({ projectId: { $in: [...projectIds] } });
}
