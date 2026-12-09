/**
 * A one-tap camera button that uploads straight to a task, for "camera on check-off" in shopping
 * mode: a `purchased` photo of the item just bought, or the `receipt` at the end of a trip.
 * Works on its own (give it `taskId`); inside a TaskPhotosProvider the new photo also shows up in
 * the strip and line thumbnails at once.
 */

import { useRef, useState } from 'react';
import { uploadAttachment } from '../../api/attachments';
import type { Attachment, PhotoRole } from '../../types';
import { imageFiles, preparePhoto } from '../../utils/imageResize';
import { useTaskPhotos } from './TaskPhotosContext';

interface Props {
  taskId: string;
  role?: PhotoRole;
  subtaskPath?: string[];
  materialLineId?: string;
  label?: string;
  className?: string;
  disabled?: boolean;
  onUploaded?: (photo: Attachment) => void;
  onError?: (message: string) => void;
}

export function PhotoCaptureButton({
  taskId,
  role = 'purchased',
  subtaskPath,
  materialLineId,
  label = 'Photo',
  className,
  disabled,
  onUploaded,
  onError,
}: Props) {
  const ctx = useTaskPhotos();
  const inputRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);

  const handle = async (file: File) => {
    setBusy(true);
    try {
      const prepared = await preparePhoto(file);
      const photo = await uploadAttachment(taskId, {
        ...prepared,
        role,
        subtaskPath,
        materialLineId,
        takenAt: file.lastModified ? new Date(file.lastModified) : undefined,
      });
      if (ctx?.taskId === taskId) ctx.adopt(photo);
      onUploaded?.(photo);
    } catch (err) {
      onError?.(err instanceof Error ? err.message : 'Upload failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <button
        type="button"
        className={`photo-capture-button ${className ?? ''}`}
        disabled={disabled || busy}
        aria-label={`Take a ${role} photo`}
        onClick={() => inputRef.current?.click()}
      >
        <span aria-hidden="true">📷</span>
        {label && <span>{busy ? 'Uploading…' : label}</span>}
      </button>
      <input
        ref={inputRef}
        type="file"
        accept="image/*"
        capture="environment"
        hidden
        onChange={(event) => {
          const [file] = imageFiles(event.target.files);
          event.target.value = '';
          if (file) void handle(file);
        }}
      />
    </>
  );
}
