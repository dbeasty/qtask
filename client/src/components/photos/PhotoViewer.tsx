/** Full-screen photo viewer: hold the reference photo up next to the shelf. */

import { useEffect, useState } from 'react';
import { PHOTO_READ_LABELS, PHOTO_ROLE_LABELS, type Attachment, type PhotoReadMode, type PhotoRole } from '../../types';
import { AuthedImage } from './AuthedImage';

interface Props {
  photos: Attachment[];
  index: number;
  onIndexChange: (index: number) => void;
  onClose: () => void;
  canChange: (photo: Attachment) => boolean;
  addableRoles: PhotoRole[];
  onUpdate: (photo: Attachment, patch: { caption?: string | null; role?: PhotoRole }) => Promise<void>;
  onDelete: (photo: Attachment) => Promise<void>;
  /** "Read this photo" actions for a photo (none when the vision model is off). */
  readModes?: (photo: Attachment) => PhotoReadMode[];
  onRead?: (photo: Attachment, mode: PhotoReadMode) => void;
}

export function PhotoViewer({ photos, index, onIndexChange, onClose, canChange, addableRoles, onUpdate, onDelete, readModes, onRead }: Props) {
  const photo = photos[Math.min(index, photos.length - 1)]!;
  const editable = canChange(photo);
  const reads = onRead && readModes ? readModes(photo) : [];
  const [caption, setCaption] = useState(photo.caption ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  useEffect(() => {
    setCaption(photo.caption ?? '');
    setConfirmDelete(false);
    setError(null);
  }, [photo._id, photo.caption]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.target as HTMLElement | null)?.closest('input, textarea, select')) {
        if (event.key === 'Escape') (event.target as HTMLElement).blur();
        return;
      }
      if (event.key === 'Escape') onClose();
      else if (event.key === 'ArrowRight' && index < photos.length - 1) onIndexChange(index + 1);
      else if (event.key === 'ArrowLeft' && index > 0) onIndexChange(index - 1);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [index, photos.length, onClose, onIndexChange]);

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Something went wrong');
    } finally {
      setBusy(false);
    }
  };

  // An executor may only move their photo between the roles they could add it with.
  const roleOptions = addableRoles.includes(photo.role) ? addableRoles : [photo.role, ...addableRoles];

  return (
    <div className="photo-viewer" role="dialog" aria-modal="true" aria-label="Photo viewer" onClick={onClose}>
      <div className="photo-viewer-stage" onClick={(event) => event.stopPropagation()}>
        <AuthedImage url={photo.url} alt={photo.caption || `${PHOTO_ROLE_LABELS[photo.role]} photo`} className="photo-viewer-image" />
        {index > 0 && (
          <button type="button" className="photo-viewer-nav photo-viewer-prev" aria-label="Previous photo" onClick={() => onIndexChange(index - 1)}>
            ‹
          </button>
        )}
        {index < photos.length - 1 && (
          <button type="button" className="photo-viewer-nav photo-viewer-next" aria-label="Next photo" onClick={() => onIndexChange(index + 1)}>
            ›
          </button>
        )}
      </div>
      <div className="photo-viewer-bar" onClick={(event) => event.stopPropagation()}>
        <span className="photo-viewer-count">
          {index + 1} / {photos.length}
        </span>
        {editable ? (
          <>
            <select
              aria-label="Photo role"
              value={photo.role}
              disabled={busy}
              onChange={(event) => void run(() => onUpdate(photo, { role: event.target.value as PhotoRole }))}
            >
              {roleOptions.map((role) => (
                <option key={role} value={role} disabled={!addableRoles.includes(role)}>
                  {PHOTO_ROLE_LABELS[role]}
                </option>
              ))}
            </select>
            <input
              type="text"
              className="photo-viewer-caption"
              placeholder="Add a caption"
              value={caption}
              maxLength={500}
              disabled={busy}
              onChange={(event) => setCaption(event.target.value)}
              onBlur={() => {
                if (caption.trim() !== (photo.caption ?? '')) void run(() => onUpdate(photo, { caption: caption.trim() || null }));
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') (event.target as HTMLInputElement).blur();
              }}
            />
            {confirmDelete ? (
              <span className="photo-viewer-confirm">
                Delete this photo?
                <button type="button" className="danger-button" disabled={busy} onClick={() => void run(() => onDelete(photo))}>
                  Delete
                </button>
                <button type="button" disabled={busy} onClick={() => setConfirmDelete(false)}>
                  Keep
                </button>
              </span>
            ) : (
              <button type="button" disabled={busy} onClick={() => setConfirmDelete(true)}>
                Delete
              </button>
            )}
          </>
        ) : (
          <>
            <span className="photo-role-chip">{PHOTO_ROLE_LABELS[photo.role]}</span>
            {photo.caption && <span className="photo-viewer-caption-text">{photo.caption}</span>}
          </>
        )}
        {reads.map((mode) => (
          <button
            key={mode}
            type="button"
            className="photo-read-button"
            disabled={busy}
            title="Suggest changes from this photo; you review them before anything is saved"
            onClick={() => onRead?.(photo, mode)}
          >
            {PHOTO_READ_LABELS[mode]}
          </button>
        ))}
        <button type="button" className="photo-viewer-close" aria-label="Close" onClick={onClose}>
          ×
        </button>
        {error && <span className="photo-error">{error}</span>}
      </div>
    </div>
  );
}
