/**
 * Keeps task photos in step with the task tree: deleting a task, subtask or material line deletes
 * its photos and their stored bytes, and moving a subtask (within a task, out to a task of its own,
 * or a task into another as a subtask) carries its photos along.
 *
 * Kept apart from attachmentService so taskService can call it without an import cycle. Every
 * function here is best effort for the bytes: the document goes first, so a storage hiccup leaves
 * an orphaned file (harmless, invisible) rather than a photo whose image is gone.
 */

import { collection } from '../data/index.js';
import type { AttachmentDoc } from '../data/documents.js';
import { createLogger } from '../utils/logger.js';
import { getObjectStorage } from './storage/index.js';

const logger = createLogger('attachments');

export function attachmentDocs() {
  return collection<AttachmentDoc>('attachments');
}

/** Removes the stored image and thumbnail of each photo. Failures are logged, not thrown. */
export async function deleteStoredBytes(photos: Array<Pick<AttachmentDoc, 'storageKey' | 'thumbKey'>>): Promise<void> {
  const keys = new Set<string>();
  for (const photo of photos) {
    if (photo.storageKey) keys.add(photo.storageKey);
    if (photo.thumbKey) keys.add(photo.thumbKey);
  }
  if (keys.size === 0) return;
  const storage = getObjectStorage();
  await Promise.all(
    [...keys].map((key) =>
      storage.delete(key).catch((error: unknown) => {
        logger.warn('Could not delete stored photo bytes', { key, error: (error as Error).message });
      })
    )
  );
}

async function deleteWhere(filter: Record<string, unknown>): Promise<number> {
  const photos = await attachmentDocs().find(filter);
  if (photos.length === 0) return 0;
  await attachmentDocs().deleteMany({ _id: { $in: photos.map((photo) => photo._id) } });
  await deleteStoredBytes(photos);
  return photos.length;
}

/** All photos of these tasks, documents and bytes. */
export async function deleteAttachmentsForTasks(taskIds: string[]): Promise<number> {
  if (taskIds.length === 0) return 0;
  return deleteWhere({ taskId: { $in: taskIds } });
}

/**
 * Re-homes photos to another task: those under subtask `underSubtaskId` (itself and its
 * descendants), or every photo of the task when it is null. The part of each path below that
 * subtask is kept and `newPrefix` is put in front of it.
 */
export async function moveAttachments(
  fromTaskId: string,
  underSubtaskId: string | null,
  toTaskId: string,
  newPrefix: string[]
): Promise<void> {
  const photos = await attachmentDocs().find({ taskId: fromTaskId });
  for (const photo of photos) {
    const path = photo.subtaskPath ?? [];
    let rest: string[];
    if (underSubtaskId === null) rest = path;
    else {
      const at = path.indexOf(underSubtaskId);
      if (at < 0) continue;
      rest = path.slice(at + 1);
    }
    await attachmentDocs().updateOne(
      { _id: photo._id },
      { $set: { taskId: toTaskId, subtaskPath: [...newPrefix, ...rest] } }
    );
  }
}

/**
 * Keeps the photos of lines that leave the list without being deleted (Finish trip moves bought
 * and skipped lines to the trip history): each photo stays on the task, unlinked from its line,
 * and takes the line's description as its caption if it had none, so a "purchased" photo or a
 * reference shot is still findable after the trip. Must run before the save that drops the lines,
 * or the cascade in reconcileTaskAttachments would delete them.
 */
export async function keepPhotosOfFinishedLines(
  taskId: string,
  lines: Array<{ _id?: unknown; description?: unknown }>
): Promise<void> {
  const byId = new Map(
    lines.filter((line) => line._id).map((line) => [String(line._id), String(line.description ?? '').trim()])
  );
  if (byId.size === 0) return;
  const photos = await attachmentDocs().find({ taskId, materialLineId: { $in: [...byId.keys()] } });
  for (const photo of photos) {
    const description = byId.get(photo.materialLineId!) ?? '';
    await attachmentDocs().updateOne(
      { _id: photo._id },
      {
        $unset: { materialLineId: '' },
        ...(!photo.caption && description ? { $set: { caption: description.slice(0, 500) } } : {}),
      }
    );
  }
}

type TreeNode = { _id?: unknown; materials?: unknown; subtasks?: unknown };

function lineIdsOf(node: TreeNode): Set<string> {
  const ids = new Set<string>();
  if (Array.isArray(node.materials)) {
    for (const line of node.materials as Array<{ _id?: unknown }>) if (line?._id) ids.add(String(line._id));
  }
  return ids;
}

/**
 * Brings a task's photos in line with its tree after it changed. A subtask is found by its own id
 * (the last element of the path; ids are unique within a task), so a photo follows a subtask that
 * moved and is deleted with one that is gone; a line photo is deleted with its line.
 */
export async function reconcileTaskAttachments(task: TreeNode & { _id: unknown }): Promise<void> {
  const taskId = String(task._id);
  const photos = await attachmentDocs().find({ taskId });
  if (photos.length === 0) return;

  const nodes = new Map<string, { path: string[]; lines: Set<string> }>();
  const walk = (children: unknown, parentPath: string[]) => {
    if (!Array.isArray(children)) return;
    for (const child of children as TreeNode[]) {
      if (!child?._id) continue;
      const path = [...parentPath, String(child._id)];
      nodes.set(String(child._id), { path, lines: lineIdsOf(child) });
      walk(child.subtasks, path);
    }
  };
  walk(task.subtasks, []);
  const rootLines = lineIdsOf(task);

  const gone: AttachmentDoc[] = [];
  for (const photo of photos) {
    const path = photo.subtaskPath ?? [];
    let owner: { path: string[]; lines: Set<string> } | undefined;
    if (path.length === 0) owner = { path: [], lines: rootLines };
    else owner = nodes.get(path[path.length - 1]!);

    if (!owner || (photo.materialLineId && !owner.lines.has(photo.materialLineId))) {
      gone.push(photo);
      continue;
    }
    const moved = owner.path.length !== path.length || owner.path.some((id, i) => id !== path[i]);
    if (moved) await attachmentDocs().updateOne({ _id: photo._id }, { $set: { subtaskPath: owner.path } });
  }
  if (gone.length > 0) {
    await attachmentDocs().deleteMany({ _id: { $in: gone.map((photo) => photo._id) } });
    await deleteStoredBytes(gone);
  }
}

/** reconcileTaskAttachments that never fails the task change it follows. */
export async function reconcileTaskAttachmentsSafely(task: TreeNode & { _id: unknown }): Promise<void> {
  try {
    await reconcileTaskAttachments(task);
  } catch (error) {
    logger.warn('Could not reconcile task photos', { taskId: String(task._id), error: (error as Error).message });
  }
}
