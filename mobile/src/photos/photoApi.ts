/** Task photo routes (docs/Shopping_Plan.md §3.5). Bytes are behind auth: send the bearer token. */

import type { Attachment, PhotoProposal, PhotoReadMode, PhotoRole, ProposedItem } from '@qtask/shared';
import { ApiError, resolveBaseUrl } from '../api/client';
import { getStoredToken } from '../config/storage';
import { dataMode, modeState } from '../local/mode';

// Loaded on first use only, like the local task API in api/client.ts.
const local = () => require('../local/localPhotos') as typeof import('../local/localPhotos');
const runtime = () => (require('../local/runtime') as typeof import('../local/runtime')).offline;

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
  if (dataMode() === 'local') return local().listAttachments(taskId);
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
  if (dataMode() === 'local') return local().createAttachment(taskId, input);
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
  if (dataMode() === 'local') return local().updateAttachment(id, patch);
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
  if (dataMode() === 'local') return local().deleteAttachment(id);
  await parse<void>(await send(`/api/attachments/${encodeURIComponent(id)}`, { method: 'DELETE' }));
}

export interface PhotoSource {
  uri: string;
  headers?: Record<string, string>;
  /** The device's own copy of exactly this image: it will not change, so nothing to wait for. */
  onDevice?: boolean;
}

/**
 * An <Image> source for a photo: the file on this device when it is here (a thumbnail stands in
 * for a full image that has not arrived), otherwise the server's authenticated URL. Null when
 * the photo is on neither: used without an account, and the bytes have not been shared yet.
 */
export async function authedImageSource(url: string): Promise<PhotoSource | null> {
  if (dataMode() === 'local') {
    const here = await local().localPhotoUri(url);
    if (here.uri) return { uri: here.uri, onDevice: here.exact };
    if (modeState().accountless) return null;
  }
  return { uri: `${await resolveBaseUrl()}${url}`, headers: await authHeaders() };
}

let visionAvailable: Promise<boolean> | null = null;

/** Whether the server offers "Read this photo" (docs/Shopping_Plan.md §5.7); cached per app run. */
export function photoVisionAvailable(): Promise<boolean> {
  if (modeState().accountless) return Promise.resolve(false);
  visionAvailable ??= send('/health')
    .then((response) => response.json() as Promise<{ features?: { photoVision?: boolean } }>)
    .then((health) => health.features?.photoVision === true)
    .catch(() => {
      visionAvailable = null;
      return false;
    });
  return visionAvailable;
}

/**
 * The model runs on the server, so in offline mode the photo has to be there first, and what it
 * changes there has to come back.
 */
async function onServer<T>(work: () => Promise<T>): Promise<T> {
  if (dataMode() !== 'local') return work();
  await runtime().syncNow();
  return work();
}

const json = { 'Content-Type': 'application/json' };

/** The vision model's reading of a photo: a proposal only, nothing is written. */
export async function readPhoto(id: string, mode: PhotoReadMode): Promise<PhotoProposal> {
  const body = await onServer(async () =>
    parse<{ proposal: PhotoProposal }>(
      await send(`/api/attachments/${encodeURIComponent(id)}/read`, { method: 'POST', headers: json, body: JSON.stringify({ mode }) })
    )
  );
  return body.proposal;
}

async function applied<T>(path: string, input: unknown): Promise<T> {
  const result = await onServer(async () => parse<T>(await send(path, { method: 'POST', headers: json, body: JSON.stringify(input) })));
  if (dataMode() === 'local') await runtime().syncNow();
  return result;
}

export async function applyPhotoItems(id: string, input: { subtaskPath?: string[]; items: ProposedItem[] }): Promise<{ added: number }> {
  return applied(`/api/attachments/${encodeURIComponent(id)}/read/apply-items`, input);
}

export async function applyPhotoPrices(
  id: string,
  input: { prices: Array<{ lineId: string; subtaskPath: string[]; actualUnitPrice: number }> }
): Promise<{ updated: number }> {
  return applied(`/api/attachments/${encodeURIComponent(id)}/read/apply-prices`, input);
}
