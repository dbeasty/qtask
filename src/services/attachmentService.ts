/**
 * Photos on tasks, subtasks and material lines (docs/Shopping_Plan.md §3.5, Phase 3).
 *
 * Permissions follow the task's project role: viewers see photos, editors add, edit and delete
 * any, and executors — the person doing the shopping — may add `purchased`, `receipt` and
 * `location` photos and change or delete their own (src/types/attachment.ts).
 *
 * Every upload is sniffed (the declared type is ignored), size-limited, and has its metadata
 * stripped server-side even though clients already re-encode: a camera photo knows where it was
 * taken. Bytes are only ever served through the authenticated routes, never a public URL.
 */

import { createHash, randomUUID } from 'node:crypto';
import { config } from '../config/index.js';
import type { AttachmentDoc, TaskDoc } from '../data/documents.js';
import { canAddPhoto, canChangePhoto, type PhotoRole } from '../types/attachment.js';
import { HttpError } from '../utils/httpError.js';
import { ImageFormatError, imageDimensions, sniffImageType, stripImageMetadata, type ImageType } from '../utils/images.js';
import { logActivity } from './activityService.js';
import { attachmentDocs, deleteStoredBytes } from './attachmentCascade.js';
import { extensionForContentType, getObjectStorage, type StoredObject } from './storage/index.js';
import { taskService } from './taskService.js';

export interface UploadedImage {
  buffer: Buffer;
}

export interface CreateAttachmentInput {
  photo: UploadedImage;
  thumb?: UploadedImage;
  role: PhotoRole;
  subtaskPath?: string[];
  materialLineId?: string;
  caption?: string;
  takenAt?: Date;
  /** What the client measured; the header's own values win when it has them. */
  width?: number;
  height?: number;
}

export interface AttachmentFilter {
  role?: PhotoRole;
  materialLineId?: string;
  /** Photos on exactly this subtask; `[]` = the task's own photos. Omitted = all. */
  subtaskPath?: string[];
}

/** What the API returns: no storage keys, URLs to the authenticated byte routes instead. */
export function serializeAttachment(doc: AttachmentDoc) {
  const id = String(doc._id);
  return {
    _id: id,
    taskId: doc.taskId,
    subtaskPath: doc.subtaskPath ?? [],
    materialLineId: doc.materialLineId,
    storeLocationId: doc.storeLocationId,
    role: doc.role,
    contentType: doc.contentType,
    width: doc.width,
    height: doc.height,
    bytes: doc.bytes,
    sha256: doc.sha256,
    caption: doc.caption,
    takenAt: doc.takenAt,
    createdBy: doc.createdBy,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
    url: `/api/attachments/${id}/file`,
    thumbUrl: `/api/attachments/${id}/thumb`,
  };
}

export type SerializedAttachment = ReturnType<typeof serializeAttachment>;

function prepareImage(image: UploadedImage, maxBytes: number, label: string): { body: Buffer; type: ImageType } {
  if (image.buffer.length === 0) throw new HttpError(400, `${label} is empty`);
  if (image.buffer.length > maxBytes) throw new HttpError(413, `${label} exceeds the maximum size`);
  const type = sniffImageType(image.buffer);
  if (!type) throw new HttpError(415, `${label} must be a PNG, JPEG or WebP image`);
  try {
    return { body: stripImageMetadata(image.buffer, type), type };
  } catch (error) {
    if (error instanceof ImageFormatError) throw new HttpError(400, `${label} is not a valid image`);
    throw error;
  }
}

type Node = { _id?: unknown; materials?: unknown; subtasks?: unknown };

function findNode(task: TaskDoc, path: string[]): Node | null {
  let node: Node = task as unknown as Node;
  for (const id of path) {
    const children = Array.isArray(node.subtasks) ? (node.subtasks as Node[]) : [];
    const next = children.find((child) => String(child._id) === id);
    if (!next) return null;
    node = next;
  }
  return node;
}

export class AttachmentService {
  async list(userId: string, taskId: string, filter: AttachmentFilter = {}): Promise<SerializedAttachment[]> {
    await taskService.assertTaskAccess(userId, taskId, 'viewer');
    const query: Record<string, unknown> = { taskId };
    if (filter.role) query.role = filter.role;
    if (filter.materialLineId) query.materialLineId = filter.materialLineId;
    let docs = await attachmentDocs().find(query, { sort: { createdAt: 1 } });
    if (filter.subtaskPath) {
      const want = filter.subtaskPath;
      docs = docs.filter((doc) => {
        const path = doc.subtaskPath ?? [];
        return path.length === want.length && path.every((id, i) => id === want[i]);
      });
    }
    return docs.map(serializeAttachment);
  }

  async create(userId: string, taskId: string, input: CreateAttachmentInput): Promise<SerializedAttachment> {
    const { task, role } = await taskService.assertTaskAccess(userId, taskId, 'viewer');
    if (!canAddPhoto(role, input.role)) {
      throw new HttpError(403, `Your role (${role}) cannot add ${input.role} photos`);
    }

    const subtaskPath = input.subtaskPath ?? [];
    const owner = findNode(task, subtaskPath);
    if (!owner) throw new HttpError(400, 'Invalid subtask path');
    if (input.materialLineId) {
      const lines = Array.isArray(owner.materials) ? (owner.materials as Array<{ _id?: unknown }>) : [];
      if (!lines.some((line) => String(line._id) === input.materialLineId)) {
        throw new HttpError(400, 'Material line not found');
      }
    }

    const photo = prepareImage(input.photo, config.attachments.maxPhotoBytes, 'Photo');
    const thumb = input.thumb ? prepareImage(input.thumb, config.attachments.maxThumbBytes, 'Thumbnail') : null;
    const size = imageDimensions(photo.body, photo.type);

    const id = randomUUID();
    const storageKey = `attachments/${id}.${extensionForContentType(photo.type)}`;
    const thumbKey = thumb ? `attachments/${id}.thumb.${extensionForContentType(thumb.type)}` : storageKey;

    const storage = getObjectStorage();
    await storage.put(storageKey, photo.body, photo.type);
    let doc: AttachmentDoc;
    try {
      if (thumb) await storage.put(thumbKey, thumb.body, thumb.type);
      doc = await attachmentDocs().create({
        taskId,
        subtaskPath,
        ...(input.materialLineId ? { materialLineId: input.materialLineId } : {}),
        role: input.role,
        storageKey,
        thumbKey,
        contentType: photo.type,
        width: size?.width ?? Math.max(0, Math.round(input.width ?? 0)),
        height: size?.height ?? Math.max(0, Math.round(input.height ?? 0)),
        bytes: photo.body.length,
        sha256: createHash('sha256').update(photo.body).digest('hex'),
        thumbSha256: createHash('sha256').update(thumb ? thumb.body : photo.body).digest('hex'),
        ...(input.caption?.trim() ? { caption: input.caption.trim() } : {}),
        ...(input.takenAt ? { takenAt: input.takenAt } : {}),
        createdBy: userId,
      });
    } catch (error) {
      await deleteStoredBytes([{ storageKey, thumbKey }]);
      throw error;
    }

    await logActivity({
      taskId,
      userId,
      action: 'photo.added',
      details: {
        attachmentId: String(doc._id),
        role: input.role,
        ...(subtaskPath.length > 0 ? { path: subtaskPath } : {}),
        ...(input.materialLineId ? { lineId: input.materialLineId } : {}),
      },
    });
    return serializeAttachment(doc);
  }

  /** The photo and the caller's role on its task; 404 when either is not visible to them. */
  private async load(userId: string, attachmentId: string) {
    const doc = await attachmentDocs().findById(attachmentId);
    if (!doc) throw new HttpError(404, 'Photo not found');
    const { role } = await taskService.assertTaskAccess(userId, doc.taskId, 'viewer');
    return { doc, role };
  }

  async get(userId: string, attachmentId: string): Promise<SerializedAttachment> {
    return serializeAttachment((await this.load(userId, attachmentId)).doc);
  }

  async getBytes(userId: string, attachmentId: string, variant: 'file' | 'thumb'): Promise<StoredObject & { sha256: string }> {
    const { doc } = await this.load(userId, attachmentId);
    const stored = await getObjectStorage().get(variant === 'thumb' ? doc.thumbKey : doc.storageKey);
    if (!stored) throw new HttpError(404, 'Photo bytes not found');
    return { ...stored, sha256: doc.sha256 };
  }

  async update(
    userId: string,
    attachmentId: string,
    patch: { caption?: string | null; role?: PhotoRole }
  ): Promise<SerializedAttachment> {
    const { doc, role } = await this.load(userId, attachmentId);
    if (!canChangePhoto(role, doc, userId, patch.role)) {
      throw new HttpError(403, 'You cannot change this photo');
    }
    const set: Record<string, unknown> = {};
    const unset: Record<string, unknown> = {};
    if (patch.role !== undefined) set.role = patch.role;
    if (patch.caption !== undefined) {
      const caption = patch.caption?.trim();
      if (caption) set.caption = caption;
      else unset.caption = '';
    }
    if (Object.keys(set).length === 0 && Object.keys(unset).length === 0) {
      throw new HttpError(400, 'Nothing to update');
    }
    const updated = await attachmentDocs().findByIdAndUpdate(
      attachmentId,
      { ...(Object.keys(set).length ? { $set: set } : {}), ...(Object.keys(unset).length ? { $unset: unset } : {}) },
      { returnDocument: 'after' }
    );
    if (!updated) throw new HttpError(404, 'Photo not found');
    return serializeAttachment(updated);
  }

  async delete(userId: string, attachmentId: string): Promise<void> {
    const { doc, role } = await this.load(userId, attachmentId);
    if (!canChangePhoto(role, doc, userId)) {
      throw new HttpError(403, 'You cannot delete this photo');
    }
    await attachmentDocs().deleteOne({ _id: doc._id });
    await deleteStoredBytes([doc]);
    await logActivity({
      taskId: doc.taskId,
      userId,
      action: 'photo.removed',
      details: { attachmentId, role: doc.role },
    });
  }
}

export const attachmentService = new AttachmentService();
