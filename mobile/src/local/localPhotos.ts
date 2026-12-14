/**
 * Task photos answered from the device: the phone's side of src/services/attachmentService.ts.
 * A photo taken here is a file and an `attachments` document on the phone at once, visible with
 * no network; the sync round then sends the document and, by its sha256, the bytes
 * (src/sync/blobs.ts). Photos taken elsewhere arrive the same way.
 */

import { createHash, randomUUID } from 'node:crypto';
import { File } from 'expo-file-system';
import type { Attachment, PhotoRole } from '@qtask/shared';
import type { Doc } from '@qtask/server/data/types';
import { DEFAULT_BLOB_LIMITS } from '@qtask/server/sync/blobs';
import { canAddPhoto, canChangePhoto } from '@qtask/server/types/attachment';
import { ImageFormatError, imageDimensions, sniffImageType, stripImageMetadata, type ImageType } from '@qtask/server/utils/images';
import type { UploadFiles } from '../photos/photoApi';
import { LocalApiError, done, findNode, loadTask, logActivity, me, ready, type TaskNode } from './access';
import { withLock } from './lock';
import { photoStorage } from './photoStorage';

/** Writing a photo's files and sweeping unused ones never overlap. */
export const PHOTO_FILES_LOCK = 'photo-files';

const EXTENSION: Record<ImageType, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };

const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : undefined);

function serialize(doc: Doc): Attachment {
  const id = String(doc._id);
  return {
    _id: id,
    taskId: String(doc.taskId),
    subtaskPath: (doc.subtaskPath as string[] | undefined) ?? [],
    materialLineId: doc.materialLineId as string | undefined,
    storeLocationId: doc.storeLocationId as string | undefined,
    role: doc.role as PhotoRole,
    contentType: doc.contentType as Attachment['contentType'],
    width: Number(doc.width ?? 0),
    height: Number(doc.height ?? 0),
    bytes: Number(doc.bytes ?? 0),
    sha256: String(doc.sha256 ?? ''),
    caption: doc.caption as string | undefined,
    takenAt: iso(doc.takenAt),
    createdBy: String(doc.createdBy),
    createdAt: iso(doc.createdAt) ?? new Date(0).toISOString(),
    updatedAt: iso(doc.updatedAt),
    url: `/api/attachments/${id}/file`,
    thumbUrl: `/api/attachments/${id}/thumb`,
  };
}

async function readImage(uri: string, maxBytes: number, label: string): Promise<{ body: Buffer; type: ImageType }> {
  const body = Buffer.from(await new File(uri).bytes());
  if (body.length === 0) throw new LocalApiError(`${label} is empty`, 400);
  if (body.length > maxBytes) throw new LocalApiError(`${label} is too large`, 413);
  const type = sniffImageType(body);
  if (!type) throw new LocalApiError(`${label} must be a PNG, JPEG or WebP image`, 415);
  try {
    return { body: Buffer.from(stripImageMetadata(body, type)), type };
  } catch (error) {
    if (error instanceof ImageFormatError) throw new LocalApiError(`${label} is not a valid image`, 400);
    throw error;
  }
}

const sha256 = (body: Buffer): string => createHash('sha256').update(body).digest('hex');

export async function listAttachments(taskId: string): Promise<Attachment[]> {
  const store = await ready();
  await loadTask(taskId);
  return (await store.collection('attachments').find({ taskId }, { sort: { createdAt: 1 } })).map(serialize);
}

export async function createAttachment(taskId: string, input: UploadFiles): Promise<Attachment> {
  const store = await ready();
  const { task, role } = await loadTask(taskId);
  if (!canAddPhoto(role, input.role)) throw new LocalApiError(`Your role (${role}) cannot add ${input.role} photos`, 403);
  const subtaskPath = input.subtaskPath ?? [];
  const node = findNode(task, subtaskPath);
  if (!node) throw new LocalApiError('Invalid subtask path', 400);
  if (input.materialLineId) {
    const lines = Array.isArray(node.materials) ? (node.materials as Array<{ _id?: unknown }>) : [];
    if (!lines.some((line) => String(line._id) === input.materialLineId)) throw new LocalApiError('Material line not found', 400);
  }
  const photo = await readImage(input.photoUri, DEFAULT_BLOB_LIMITS.maxFullBytes, 'Photo');
  const thumb = await readImage(input.thumbUri, DEFAULT_BLOB_LIMITS.maxThumbBytes, 'Thumbnail');
  const size = imageDimensions(photo.body, photo.type);
  const id = randomUUID();
  const storageKey = `attachments/${id}.${EXTENSION[photo.type]}`;
  const thumbKey = `attachments/${id}.thumb.${EXTENSION[thumb.type]}`;

  const doc = await withLock(PHOTO_FILES_LOCK, async () => {
    await photoStorage.put(storageKey, photo.body, photo.type);
    try {
      await photoStorage.put(thumbKey, thumb.body, thumb.type);
      return await store.collection('attachments').create({
        taskId,
        subtaskPath,
        ...(input.materialLineId ? { materialLineId: input.materialLineId } : {}),
        role: input.role,
        storageKey,
        thumbKey,
        contentType: photo.type,
        width: size?.width ?? input.width ?? 0,
        height: size?.height ?? input.height ?? 0,
        bytes: photo.body.length,
        sha256: sha256(photo.body),
        thumbSha256: sha256(thumb.body),
        ...(input.caption?.trim() ? { caption: input.caption.trim() } : {}),
        ...(input.takenAt ? { takenAt: new Date(input.takenAt) } : {}),
        createdBy: me(),
      });
    } catch (error) {
      await removeFiles([{ storageKey, thumbKey }]);
      throw error;
    }
  });
  await logActivity(taskId, 'photo.added', {
    attachmentId: String(doc._id),
    role: input.role,
    ...(subtaskPath.length ? { path: subtaskPath } : {}),
    ...(input.materialLineId ? { lineId: input.materialLineId } : {}),
  });
  return done(serialize(doc));
}

async function load(id: string) {
  const store = await ready();
  const doc = await store.collection('attachments').findById(id);
  if (!doc) throw new LocalApiError('Photo not found', 404);
  const { role } = await loadTask(String(doc.taskId));
  return { store, doc, role, photo: { createdBy: String(doc.createdBy) } };
}

export async function updateAttachment(id: string, patch: { caption?: string | null; role?: PhotoRole }): Promise<Attachment> {
  const { store, role, photo } = await load(id);
  if (!canChangePhoto(role, photo, me(), patch.role)) throw new LocalApiError('You cannot change this photo', 403);
  const $set: Doc = {};
  const $unset: Doc = {};
  if (patch.role !== undefined) $set.role = patch.role;
  if (patch.caption !== undefined) {
    const caption = patch.caption?.trim();
    if (caption) $set.caption = caption;
    else $unset.caption = '';
  }
  const updated = await store.collection('attachments').findByIdAndUpdate(
    id,
    { ...(Object.keys($set).length ? { $set } : {}), ...(Object.keys($unset).length ? { $unset } : {}) },
    { returnDocument: 'after' },
  );
  if (!updated) throw new LocalApiError('Photo not found', 404);
  return done(serialize(updated));
}

async function removeFiles(photos: Array<{ storageKey?: unknown; thumbKey?: unknown }>): Promise<void> {
  for (const photo of photos) {
    for (const key of new Set([photo.storageKey, photo.thumbKey])) {
      if (typeof key === 'string' && key) await photoStorage.delete(key).catch(() => undefined);
    }
  }
}

async function removePhotos(photos: Doc[]): Promise<void> {
  if (!photos.length) return;
  const store = await ready();
  await store.collection('attachments').deleteMany({ _id: { $in: photos.map((p) => String(p._id)) } });
  await removeFiles(photos);
}

export async function deleteAttachment(id: string): Promise<void> {
  const { doc, role, photo } = await load(id);
  if (!canChangePhoto(role, photo, me())) throw new LocalApiError('You cannot delete this photo', 403);
  await removePhotos([doc]);
  await logActivity(String(doc.taskId), 'photo.removed', { attachmentId: id, role: doc.role });
  await done(undefined);
}

/** Every photo of a deleted task. */
export async function deletePhotosOfTask(taskId: string): Promise<void> {
  const store = await ready();
  await removePhotos(await store.collection('attachments').find({ taskId }));
}

/** The photos of an item that was removed from its list. */
export async function deletePhotosOfLine(taskId: string, lineId: string): Promise<void> {
  const store = await ready();
  await removePhotos(await store.collection('attachments').find({ taskId, materialLineId: lineId }));
}

/** Finish trip: photos of bought lines stay on the task, named after the item (as on the server). */
export async function keepPhotosOfFinishedLines(taskId: string, lines: Array<{ _id?: unknown; description?: unknown }>): Promise<void> {
  const store = await ready();
  const names = new Map(lines.map((line) => [String(line._id), String(line.description ?? '').trim()]));
  const photos = await store.collection('attachments').find({ taskId, materialLineId: { $in: [...names.keys()] } });
  for (const photo of photos) {
    const name = names.get(String(photo.materialLineId)) ?? '';
    await store.collection('attachments').updateOne(
      { _id: String(photo._id) },
      { $unset: { materialLineId: '' }, ...(!photo.caption && name ? { $set: { caption: name.slice(0, 500) } } : {}) },
    );
  }
}

/**
 * The file to show for `/api/attachments/:id/file|thumb`: the one asked for, or the thumbnail
 * while the full image has not arrived (over Bluetooth only thumbnails travel).
 */
export async function localPhotoUri(url: string): Promise<{ uri: string | null; exact: boolean }> {
  const match = /\/api\/attachments\/([^/]+)\/(file|thumb)$/.exec(url);
  if (!match) return { uri: null, exact: false };
  const store = await ready();
  const doc = await store.collection('attachments').findById(match[1]!);
  if (!doc) return { uri: null, exact: false };
  const wanted = match[2] === 'thumb' ? doc.thumbKey : doc.storageKey;
  const uri = typeof wanted === 'string' ? photoStorage.uri(wanted) : null;
  if (uri) return { uri, exact: true };
  return { uri: typeof doc.thumbKey === 'string' ? photoStorage.uri(doc.thumbKey) : null, exact: false };
}

export type { TaskNode };
