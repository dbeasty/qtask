/**
 * Stores and where things are in them (docs/Shopping_Plan.md §3.6, §5.6) — the shapes and the
 * permission rules shared by the REST routes and the sync hub.
 *
 * A store belongs to a project (so a household or a crew learns aisles together); a store with
 * no project is the creating user's own, for shopping lists that live outside any project.
 */

import { roleAtLeast, type ProjectRole } from './project.js';

export interface StoreGeo {
  lat: number;
  lng: number;
}

/** One finished trip's category sequence, kept to learn the walking order. */
export interface StoreTripOrder {
  at: string;
  categories: string[];
}

export interface SerializedStore {
  _id: string;
  projectId: string | null;
  userId: string;
  name: string;
  address?: string;
  geo?: StoreGeo;
  /** Walking order of categories; learned from trips unless `categoryOrderManual`. */
  categoryOrder: string[];
  categoryOrderManual: boolean;
  /** How many trips the learned order is based on. */
  tripCount: number;
  notes?: string;
  createdAt: string;
  updatedAt: string;
}

export interface SerializedStoreLocation {
  _id: string;
  storeId: string;
  /** Normalised description (`itemKeyOf`). */
  itemKey: string;
  /** The description it was recorded under, for display. */
  description: string;
  aisle?: string;
  section?: string;
  bay?: string;
  note?: string;
  /** A `location` photo (attachments collection). */
  photoId?: string;
  updatedBy: string;
  updatedAt: string;
}

export const STORE_TEXT_LIMITS = {
  name: 120,
  address: 300,
  notes: 1000,
  category: 64,
  aisle: 32,
  section: 64,
  bay: 32,
  note: 500,
} as const;

/** How many recent trips the learned walking order looks at. */
export const STORE_TRIP_HISTORY = 10;

/** Fields an executor may change on a store: only its position ("I'm here now"). */
export const EXECUTOR_STORE_FIELDS: ReadonlySet<string> = new Set(['geo', 'recentTrips', 'categoryOrder']);

/** Viewers read; executors use stores while shopping; editors manage them. */
export function canReadStores(role: ProjectRole): boolean {
  return roleAtLeast(role, 'viewer');
}

/** Name a new store on first use, set "I'm here now", record where items are. */
export function canUseStores(role: ProjectRole): boolean {
  return roleAtLeast(role, 'executor');
}

/** Edit name / address / notes / walking order, delete a store. */
export function canManageStores(role: ProjectRole): boolean {
  return roleAtLeast(role, 'editor');
}

/** The key a remembered location or item memory is stored under: the description alone. */
export function itemKeyOf(description: string): string {
  return description.trim().toLowerCase().replace(/\s+/g, ' ');
}

/** Store names match case- and space-insensitively. */
export function storeNameKey(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, ' ');
}
