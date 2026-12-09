/**
 * Task photos (docs/Shopping_Plan.md §3.5). Bytes are behind auth, so images are fetched with the
 * bearer token and shown through object URLs, cached per URL for the page's lifetime (a photo's
 * bytes never change: an edit is a new photo).
 */

import type { Attachment, PhotoRole } from '../types';
import { authorizedFetch } from './client';

async function json<T>(response: Response): Promise<T> {
  if (!response.ok) {
    const body = await response.json().catch(() => ({ error: response.statusText }));
    throw new Error((body as { error?: string }).error ?? 'Request failed');
  }
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

export interface AttachmentQuery {
  role?: PhotoRole;
  materialLineId?: string;
  /** Exactly this node's photos; omit for the whole task. */
  subtaskPath?: string[];
}

export async function listAttachments(taskId: string, query: AttachmentQuery = {}): Promise<Attachment[]> {
  const params = new URLSearchParams();
  if (query.role) params.set('role', query.role);
  if (query.materialLineId) params.set('materialLineId', query.materialLineId);
  if (query.subtaskPath) params.set('path', query.subtaskPath.join(','));
  const qs = params.toString();
  const body = await json<{ attachments: Attachment[] }>(
    await authorizedFetch(`/api/tasks/${encodeURIComponent(taskId)}/attachments${qs ? `?${qs}` : ''}`)
  );
  return body.attachments;
}

export interface UploadAttachmentInput {
  photo: Blob;
  thumb?: Blob;
  role: PhotoRole;
  subtaskPath?: string[];
  materialLineId?: string;
  caption?: string;
  width?: number;
  height?: number;
  takenAt?: Date;
}

export async function uploadAttachment(taskId: string, input: UploadAttachmentInput): Promise<Attachment> {
  const form = new FormData();
  form.append('role', input.role);
  if (input.subtaskPath?.length) form.append('path', input.subtaskPath.join(','));
  if (input.materialLineId) form.append('materialLineId', input.materialLineId);
  if (input.caption) form.append('caption', input.caption);
  if (input.width) form.append('width', String(input.width));
  if (input.height) form.append('height', String(input.height));
  if (input.takenAt) form.append('takenAt', input.takenAt.toISOString());
  form.append('photo', input.photo, 'photo.jpg');
  if (input.thumb) form.append('thumb', input.thumb, 'thumb.jpg');
  const body = await json<{ attachment: Attachment }>(
    await authorizedFetch(`/api/tasks/${encodeURIComponent(taskId)}/attachments`, { method: 'POST', body: form })
  );
  return body.attachment;
}

export async function updateAttachment(
  attachmentId: string,
  patch: { caption?: string | null; role?: PhotoRole }
): Promise<Attachment> {
  const body = await json<{ attachment: Attachment }>(
    await authorizedFetch(`/api/attachments/${encodeURIComponent(attachmentId)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    })
  );
  return body.attachment;
}

export async function deleteAttachment(attachmentId: string): Promise<void> {
  await json<void>(await authorizedFetch(`/api/attachments/${encodeURIComponent(attachmentId)}`, { method: 'DELETE' }));
}

const objectUrls = new Map<string, Promise<string>>();

/** An object URL for an authenticated image URL (cached). */
export function loadImageUrl(url: string): Promise<string> {
  let pending = objectUrls.get(url);
  if (!pending) {
    pending = authorizedFetch(url).then(async (response) => {
      if (!response.ok) throw new Error(`Could not load photo (${response.status})`);
      return URL.createObjectURL(await response.blob());
    });
    pending.catch(() => objectUrls.delete(url));
    objectUrls.set(url, pending);
  }
  return pending;
}

/** Frees the cached object URLs of a deleted photo. */
export function forgetImageUrls(photo: Pick<Attachment, 'url' | 'thumbUrl'>): void {
  for (const url of [photo.url, photo.thumbUrl]) {
    const pending = objectUrls.get(url);
    objectUrls.delete(url);
    void pending?.then((objectUrl) => URL.revokeObjectURL(objectUrl)).catch(() => undefined);
  }
}
