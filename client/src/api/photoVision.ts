/**
 * "Read this photo" (docs/Shopping_Plan.md §5.7): the vision model reads a task photo into a
 * proposal, which the user edits before applying. Reading writes nothing.
 */

import type { PhotoProposal, PhotoReadMode, ProposedItem, Task } from '../types';
import { authorizedFetch, checkHealth } from './client';

async function json<T>(response: Response): Promise<T> {
  if (!response.ok) {
    const body = await response.json().catch(() => ({ error: response.statusText }));
    throw new Error((body as { error?: string }).error ?? 'Request failed');
  }
  return response.json() as Promise<T>;
}

let available: Promise<boolean> | null = null;

/** Whether the server offers photo reading (cached for the page's lifetime). */
export function photoVisionAvailable(): Promise<boolean> {
  available ??= checkHealth()
    .then((health) => health.features?.photoVision !== false)
    .catch(() => false);
  return available;
}

export async function readPhoto(attachmentId: string, mode: PhotoReadMode, taskId?: string): Promise<PhotoProposal> {
  const body = await json<{ proposal: PhotoProposal }>(
    await authorizedFetch(`/api/attachments/${encodeURIComponent(attachmentId)}/read`, {
      method: 'POST',
      body: JSON.stringify({ mode, ...(taskId ? { taskId } : {}) }),
    })
  );
  return body.proposal;
}

export async function applyPhotoItems(
  attachmentId: string,
  input: { taskId?: string; subtaskPath?: string[]; items: ProposedItem[] }
): Promise<{ task: Task; added: number }> {
  return json(
    await authorizedFetch(`/api/attachments/${encodeURIComponent(attachmentId)}/read/apply-items`, {
      method: 'POST',
      body: JSON.stringify(input),
    })
  );
}

export async function applyPhotoPrices(
  attachmentId: string,
  input: { taskId?: string; prices: Array<{ lineId: string; subtaskPath: string[]; actualUnitPrice: number }> }
): Promise<{ task: Task; updated: number }> {
  return json(
    await authorizedFetch(`/api/attachments/${encodeURIComponent(attachmentId)}/read/apply-prices`, {
      method: 'POST',
      body: JSON.stringify(input),
    })
  );
}
