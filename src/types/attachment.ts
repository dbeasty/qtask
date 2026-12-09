/**
 * Photos on tasks (docs/Shopping_Plan.md §3.5) — the rules shared by the REST routes and the
 * sync hub, so a photo pushed from a device is held to the same permissions as an upload.
 */

import { roleAtLeast, type ProjectRole } from './project.js';

export const PHOTO_ROLES = ['reference', 'purchased', 'receipt', 'location', 'progress', 'general'] as const;
export type PhotoRole = (typeof PHOTO_ROLES)[number];

/** What an executor (the person doing the shopping) may photograph. */
export const EXECUTOR_PHOTO_ROLES: ReadonlySet<PhotoRole> = new Set(['purchased', 'receipt', 'location']);

export function isPhotoRole(value: unknown): value is PhotoRole {
  return typeof value === 'string' && (PHOTO_ROLES as readonly string[]).includes(value);
}

/** Viewers read; editors add anything; executors add purchased/receipt/location photos. */
export function canAddPhoto(role: ProjectRole, photoRole: PhotoRole): boolean {
  if (roleAtLeast(role, 'editor')) return true;
  return roleAtLeast(role, 'executor') && EXECUTOR_PHOTO_ROLES.has(photoRole);
}

/**
 * Editors change or delete any photo; an executor only their own, and may not move it to a role
 * they could not have added it with.
 */
export function canChangePhoto(
  role: ProjectRole,
  photo: { createdBy: string },
  userId: string,
  nextRole?: PhotoRole
): boolean {
  if (roleAtLeast(role, 'editor')) return true;
  if (!roleAtLeast(role, 'executor') || photo.createdBy !== userId) return false;
  return nextRole === undefined || EXECUTOR_PHOTO_ROLES.has(nextRole);
}
