/** Task photo routes (docs/Shopping_Plan.md §3.5). Bytes are behind auth: send the bearer token. */

import type { Attachment, PhotoRole } from '@qtask/shared';
import { ApiError, resolveBaseUrl } from '../api/client';
import { getStoredToken } from '../config/storage';

async function authHeaders(): Promise<Record<string, string>> {
  const token = await getStoredToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

async function parse<T>(response: Response): Promise<T> {
  const text = await response.text();
  const data = text ? JSON.parse(text) : undefined;
  if (!response.ok) {
    throw new ApiError((data as { error?: string } | undefined)?.error ?? response.statusText, response.status);
  }
  return data as T;
}

/** fetch that turns "no response" into ApiError status 0, so callers can tell offline from refused. */
async function send(path: string, init: RequestInit = {}): Promise<Response> {
  const baseUrl = await resolveBaseUrl();
  try {
    return await fetch(`${baseUrl}${path}`, { ...init, headers: { ...(await authHeaders()), ...(init.headers as Record<string, string>) } });
  } catch (error) {
    throw new ApiError(error instanceof Error ? error.message : 'Network request failed', 0);
  }
}

export async function listAttachments(taskId: string): Promise<Attachment[]> {
  const body = await parse<{ attachments: Attachment[] }>(await send(`/api/tasks/${encodeURIComponent(taskId)}/attachments`));
  return body.attachments;
}

export interface UploadFiles {
  role: PhotoRole;
  subtaskPath?: string[];
  materialLineId?: string;
  caption?: string;
  photoUri: string;
  thumbUri: string;
  width?: number;
  height?: number;
  takenAt?: string;
}

export async function uploadAttachmentFiles(taskId: string, input: UploadFiles): Promise<Attachment> {
  const form = new FormData();
  form.append('role', input.role);
  if (input.subtaskPath?.length) form.append('path', input.subtaskPath.join(','));
  if (input.materialLineId) form.append('materialLineId', input.materialLineId);
  if (input.caption) form.append('caption', input.caption);
  if (input.width) form.append('width', String(input.width));
  if (input.height) form.append('height', String(input.height));
  if (input.takenAt) form.append('takenAt', input.takenAt);
  // React Native's FormData sends a local file from { uri, name, type }.
  form.append('photo', { uri: input.photoUri, name: 'photo.jpg', type: 'image/jpeg' } as unknown as Blob);
  form.append('thumb', { uri: input.thumbUri, name: 'thumb.jpg', type: 'image/jpeg' } as unknown as Blob);
  const body = await parse<{ attachment: Attachment }>(
    await send(`/api/tasks/${encodeURIComponent(taskId)}/attachments`, { method: 'POST', body: form })
  );
  return body.attachment;
}

export async function updateAttachment(id: string, patch: { caption?: string | null; role?: PhotoRole }): Promise<Attachment> {
  const body = await parse<{ attachment: Attachment }>(
    await send(`/api/attachments/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    })
  );
  return body.attachment;
}

export async function deleteAttachment(id: string): Promise<void> {
  await parse<void>(await send(`/api/attachments/${encodeURIComponent(id)}`, { method: 'DELETE' }));
}

/** An <Image> source for an authenticated photo URL. */
export async function authedImageSource(url: string): Promise<{ uri: string; headers: Record<string, string> }> {
  return { uri: `${await resolveBaseUrl()}${url}`, headers: await authHeaders() };
}
