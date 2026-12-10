/**
 * The task-photos context on its own, with type-only imports, so components that only read it
 * (LinePhotoThumb inside the materials editor) add no runtime dependencies to their importers.
 */

import { createContext, useContext } from 'react';
import type { Attachment, PhotoReadMode, PhotoRole } from '../../types';

export interface UploadOptions {
  role: PhotoRole;
  materialLineId?: string;
  /** Defaults to the provider's node. */
  subtaskPath?: string[];
  caption?: string;
}

export interface TaskPhotosValue {
  taskId: string;
  /** The node the panel shows: `[]` = the task itself. */
  subtaskPath: string[];
  /** Every photo of the task (all nodes). */
  photos: Attachment[];
  loading: boolean;
  error: string | null;
  uploading: number;
  addableRoles: PhotoRole[];
  canChange: (photo: Attachment) => boolean;
  upload: (files: File[], options: UploadOptions) => Promise<Attachment[]>;
  update: (photo: Attachment, patch: { caption?: string | null; role?: PhotoRole }) => Promise<void>;
  remove: (photo: Attachment) => Promise<void>;
  /** Adds a photo uploaded elsewhere (e.g. a standalone capture button). */
  adopt: (photo: Attachment) => void;
  openViewer: (photos: Attachment[], index: number) => void;
  /** "Read this photo" actions available for a photo (empty when the vision model is off). */
  readModes: (photo: Attachment) => PhotoReadMode[];
  /** Opens the review sheet for reading a photo (§5.7). */
  readPhoto: (photo: Attachment, mode: PhotoReadMode) => void;
  refresh: () => void;
}

export const TaskPhotosContext = createContext<TaskPhotosValue | null>(null);

export function useTaskPhotos(): TaskPhotosValue | null {
  return useContext(TaskPhotosContext);
}

