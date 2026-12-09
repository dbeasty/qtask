/**
 * The task-photos context on its own, with type-only imports, so components that only read it
 * (LinePhotoThumb inside the materials editor) add no runtime dependencies to their importers.
 */

import { createContext, useContext } from 'react';
import type { Attachment, PhotoRole } from '../../types';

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
  refresh: () => void;
}

export const TaskPhotosContext = createContext<TaskPhotosValue | null>(null);

export function useTaskPhotos(): TaskPhotosValue | null {
  return useContext(TaskPhotosContext);
}

