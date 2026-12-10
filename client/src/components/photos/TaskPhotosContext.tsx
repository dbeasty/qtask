/**
 * One task's photos, loaded once and shared by everything on the task detail panel that shows
 * them: the photo strip, the thumbnails next to material lines, capture buttons, and the
 * full-screen viewer (rendered here, so any of them can open it).
 */

import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  addablePhotoRoles,
  canChangePhoto,
  photoReadModesFor,
  type Attachment,
  type PhotoReadMode,
  type PhotoRole,
  type Task,
} from '../../types';
import { photoVisionAvailable } from '../../api/photoVision';
import {
  deleteAttachment,
  forgetImageUrls,
  listAttachments,
  updateAttachment,
  uploadAttachment,
} from '../../api/attachments';
import { preparePhoto } from '../../utils/imageResize';
import { PhotoReadSheet } from './PhotoReadSheet';
import { PhotoViewer } from './PhotoViewer';
import { TaskPhotosContext, type TaskPhotosValue, type UploadOptions } from './context';

export { useTaskPhotos, type TaskPhotosValue, type UploadOptions } from './context';

interface ProviderProps {
  taskId: string;
  subtaskPath?: string[];
  currentUserId: string;
  canEdit: boolean;
  canUpdateStatus: boolean;
  /** Bump to reload (e.g. after a remote change). */
  refreshKey?: number;
  /** Called with the saved task after a photo reading was applied (§5.7). */
  onTaskChange?: (task: Task) => void;
  children: ReactNode;
}

export function TaskPhotosProvider({
  taskId,
  subtaskPath,
  currentUserId,
  canEdit,
  canUpdateStatus,
  refreshKey,
  onTaskChange,
  children,
}: ProviderProps) {
  const pathKey = (subtaskPath ?? []).join(',');
  const nodePath = useMemo(() => (pathKey ? pathKey.split(',') : []), [pathKey]);
  const [photos, setPhotos] = useState<Attachment[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(0);
  const [reloadTick, setReloadTick] = useState(0);
  const [viewer, setViewer] = useState<{ photos: Attachment[]; index: number } | null>(null);
  const [reading, setReading] = useState<{ photo: Attachment; mode: PhotoReadMode } | null>(null);
  const [visionOn, setVisionOn] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void photoVisionAvailable().then((on) => {
      if (!cancelled) setVisionOn(on);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    listAttachments(taskId)
      .then((list) => {
        if (cancelled) return;
        setPhotos(list);
        setError(null);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Could not load photos');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [taskId, refreshKey, reloadTick]);

  const access = useMemo(() => ({ canEdit, canUpdateStatus }), [canEdit, canUpdateStatus]);
  const addableRoles = useMemo(() => addablePhotoRoles(access), [access]);
  const canChange = useCallback((photo: Attachment) => canChangePhoto(access, photo, currentUserId), [access, currentUserId]);
  const readModes = useCallback(
    (photo: Attachment) => (visionOn && onTaskChange ? photoReadModesFor(photo.role, access) : []),
    [visionOn, onTaskChange, access]
  );

  const adopt = useCallback((photo: Attachment) => {
    setPhotos((current) => (current.some((p) => p._id === photo._id) ? current : [...current, photo]));
  }, []);

  const upload = useCallback(
    async (files: File[], options: UploadOptions) => {
      const added: Attachment[] = [];
      setUploading((n) => n + files.length);
      setError(null);
      for (const file of files) {
        try {
          const prepared = await preparePhoto(file);
          const photo = await uploadAttachment(taskId, {
            ...prepared,
            role: options.role,
            materialLineId: options.materialLineId,
            subtaskPath: options.subtaskPath ?? nodePath,
            caption: options.caption,
            takenAt: file.lastModified ? new Date(file.lastModified) : undefined,
          });
          added.push(photo);
          adopt(photo);
        } catch (err) {
          setError(err instanceof Error ? err.message : 'Upload failed');
        } finally {
          setUploading((n) => n - 1);
        }
      }
      return added;
    },
    [taskId, nodePath, adopt]
  );

  const update = useCallback(async (photo: Attachment, patch: { caption?: string | null; role?: PhotoRole }) => {
    const updated = await updateAttachment(photo._id, patch);
    setPhotos((current) => current.map((p) => (p._id === updated._id ? updated : p)));
    setViewer((current) =>
      current ? { ...current, photos: current.photos.map((p) => (p._id === updated._id ? updated : p)) } : current
    );
  }, []);

  const remove = useCallback(async (photo: Attachment) => {
    await deleteAttachment(photo._id);
    forgetImageUrls(photo);
    setPhotos((current) => current.filter((p) => p._id !== photo._id));
    setViewer((current) => {
      if (!current) return current;
      const remaining = current.photos.filter((p) => p._id !== photo._id);
      if (remaining.length === 0) return null;
      return { photos: remaining, index: Math.min(current.index, remaining.length - 1) };
    });
  }, []);

  const readPhoto = useCallback((photo: Attachment, mode: PhotoReadMode) => setReading({ photo, mode }), []);

  const openViewer = useCallback((list: Attachment[], index: number) => {
    if (list.length > 0) setViewer({ photos: list, index });
  }, []);

  const value = useMemo<TaskPhotosValue>(
    () => ({
      taskId,
      subtaskPath: nodePath,
      photos,
      loading,
      error,
      uploading,
      addableRoles,
      canChange,
      upload,
      update,
      remove,
      adopt,
      openViewer,
      readModes,
      readPhoto,
      refresh: () => setReloadTick((n) => n + 1),
    }),
    [taskId, nodePath, photos, loading, error, uploading, addableRoles, canChange, upload, update, remove, adopt, openViewer, readModes, readPhoto]
  );

  return (
    <TaskPhotosContext.Provider value={value}>
      {children}
      {viewer && (
        <PhotoViewer
          photos={viewer.photos}
          index={viewer.index}
          onIndexChange={(index) => setViewer((current) => (current ? { ...current, index } : current))}
          onClose={() => setViewer(null)}
          canChange={canChange}
          addableRoles={addableRoles}
          onUpdate={update}
          onDelete={remove}
          readModes={readModes}
          onRead={readPhoto}
        />
      )}
      {reading && onTaskChange && (
        <PhotoReadSheet
          key={`${reading.photo._id}-${reading.mode}`}
          photo={reading.photo}
          mode={reading.mode}
          subtaskPath={nodePath}
          onApplied={onTaskChange}
          onClose={() => setReading(null)}
        />
      )}
    </TaskPhotosContext.Provider>
  );
}
