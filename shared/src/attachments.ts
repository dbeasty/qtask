/**
 * Task photos as the clients see them (docs/Shopping_Plan.md §3.5). The server's own copy of the
 * permission rules is src/types/attachment.ts; these mirror it so a client only offers what the
 * server will accept.
 */

export type PhotoRole = 'reference' | 'purchased' | 'receipt' | 'location' | 'progress' | 'general';

export const PHOTO_ROLES: readonly PhotoRole[] = ['reference', 'purchased', 'receipt', 'location', 'progress', 'general'];

export const PHOTO_ROLE_LABELS: Record<PhotoRole, string> = {
  reference: 'Reference',
  purchased: 'Purchased',
  receipt: 'Receipt',
  location: 'Location',
  progress: 'Progress',
  general: 'General',
};

/** What an executor (the person doing the shopping) may photograph. */
export const EXECUTOR_PHOTO_ROLES: readonly PhotoRole[] = ['purchased', 'receipt', 'location'];

export interface Attachment {
  _id: string;
  taskId: string;
  subtaskPath: string[];
  materialLineId?: string;
  storeLocationId?: string;
  role: PhotoRole;
  contentType: 'image/jpeg' | 'image/png' | 'image/webp';
  width: number;
  height: number;
  bytes: number;
  sha256: string;
  caption?: string;
  takenAt?: string;
  createdBy: string;
  createdAt: string;
  updatedAt?: string;
  /** Authenticated: send the bearer token. */
  url: string;
  thumbUrl: string;
}

/** Photo roles a user may add, given what they may do on the task. */
export function addablePhotoRoles(access: { canEdit: boolean; canUpdateStatus: boolean }): PhotoRole[] {
  if (access.canEdit) return [...PHOTO_ROLES];
  if (access.canUpdateStatus) return [...EXECUTOR_PHOTO_ROLES];
  return [];
}

/** Whether a user may change or delete a photo. */
export function canChangePhoto(
  access: { canEdit: boolean; canUpdateStatus: boolean },
  photo: Pick<Attachment, 'createdBy'>,
  userId: string
): boolean {
  return access.canEdit || (access.canUpdateStatus && photo.createdBy === userId);
}

/** Photos that belong to exactly this node: `[]` = the task itself. */
export function photosOnNode(photos: Attachment[], subtaskPath: string[]): Attachment[] {
  return photos.filter(
    (photo) =>
      photo.subtaskPath.length === subtaskPath.length && photo.subtaskPath.every((id, i) => id === subtaskPath[i])
  );
}

/** Long edge and JPEG quality the clients resize to before upload. */
export const PHOTO_MAX_EDGE = 1600;
export const PHOTO_THUMB_EDGE = 320;
export const PHOTO_JPEG_QUALITY = 0.8;

/** The size to scale `width` x `height` to so its long edge is at most `maxEdge`. */
export function fitWithin(width: number, height: number, maxEdge: number): { width: number; height: number } {
  const longEdge = Math.max(width, height);
  if (longEdge <= maxEdge || longEdge === 0) return { width, height };
  const scale = maxEdge / longEdge;
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}
