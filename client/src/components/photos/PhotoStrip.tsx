/**
 * The photo strip on the task detail panel: this task's (or subtask's) photos, filterable by
 * role, with upload by camera / file picker, drag-and-drop and paste. Needs a TaskPhotosProvider.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { photosOnNode, PHOTO_ROLE_LABELS, PHOTO_ROLES, type PhotoRole } from '../../types';
import { imageFiles } from '../../utils/imageResize';
import { AuthedImage } from './AuthedImage';
import { useTaskPhotos } from './TaskPhotosContext';

function isEditableTarget(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null;
  return Boolean(element?.closest?.('input, textarea, select, [contenteditable="true"]'));
}

export function PhotoStrip() {
  const ctx = useTaskPhotos();
  const [filter, setFilter] = useState<PhotoRole | 'all'>('all');
  const [uploadRole, setUploadRole] = useState<PhotoRole | null>(null);
  const [dragging, setDragging] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const rootRef = useRef<HTMLElement>(null);

  const nodePhotos = useMemo(() => (ctx ? photosOnNode(ctx.photos, ctx.subtaskPath) : []), [ctx]);
  const shown = filter === 'all' ? nodePhotos : nodePhotos.filter((photo) => photo.role === filter);
  const counts = useMemo(() => {
    const byRole = new Map<PhotoRole, number>();
    for (const photo of nodePhotos) byRole.set(photo.role, (byRole.get(photo.role) ?? 0) + 1);
    return byRole;
  }, [nodePhotos]);

  const addable = ctx?.addableRoles ?? [];
  // Default to what makes sense for the user: an editor documents progress, an executor
  // photographs what they bought.
  const role: PhotoRole | null =
    uploadRole && addable.includes(uploadRole)
      ? uploadRole
      : filter !== 'all' && addable.includes(filter)
        ? filter
        : addable.includes('general')
          ? 'general'
          : (addable[0] ?? null);
  const canAdd = role !== null;

  const send = (files: File[]) => {
    if (!ctx || !role || files.length === 0) return;
    void ctx.upload(files, { role });
  };

  // Paste anywhere on the page while the strip is shown (not into a text field).
  useEffect(() => {
    if (!canAdd) return;
    const onPaste = (event: ClipboardEvent) => {
      if (isEditableTarget(event.target)) return;
      const files = imageFiles(event.clipboardData?.items);
      if (files.length === 0) return;
      event.preventDefault();
      send(files);
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  });

  if (!ctx) return null;
  if (!canAdd && nodePhotos.length === 0) return null;

  return (
    <section
      ref={rootRef}
      className={`photo-strip${dragging ? ' photo-strip-dragging' : ''}`}
      aria-label="Photos"
      onDragOver={(event) => {
        if (!canAdd || !Array.from(event.dataTransfer.types).includes('Files')) return;
        event.preventDefault();
        setDragging(true);
      }}
      onDragLeave={(event) => {
        if (!rootRef.current?.contains(event.relatedTarget as Node | null)) setDragging(false);
      }}
      onDrop={(event) => {
        if (!canAdd) return;
        event.preventDefault();
        setDragging(false);
        send(imageFiles(event.dataTransfer.files));
      }}
    >
      <div className="photo-strip-header">
        <h4 className="photo-strip-title">Photos</h4>
        {nodePhotos.length > 0 && (
          <div className="photo-strip-filters" role="group" aria-label="Filter photos by role">
            <button
              type="button"
              className={`photo-filter${filter === 'all' ? ' photo-filter-active' : ''}`}
              aria-pressed={filter === 'all'}
              onClick={() => setFilter('all')}
            >
              All {nodePhotos.length}
            </button>
            {PHOTO_ROLES.filter((r) => counts.has(r)).map((r) => (
              <button
                key={r}
                type="button"
                className={`photo-filter${filter === r ? ' photo-filter-active' : ''}`}
                aria-pressed={filter === r}
                onClick={() => setFilter(r)}
              >
                {PHOTO_ROLE_LABELS[r]} {counts.get(r)}
              </button>
            ))}
          </div>
        )}
      </div>

      <div className="photo-strip-row">
        {shown.map((photo, index) => (
          <button
            key={photo._id}
            type="button"
            className="photo-thumb"
            title={[PHOTO_ROLE_LABELS[photo.role], photo.caption].filter(Boolean).join(' — ')}
            onClick={() => ctx.openViewer(shown, index)}
          >
            <AuthedImage url={photo.thumbUrl} alt={photo.caption || `${PHOTO_ROLE_LABELS[photo.role]} photo`} className="photo-thumb-image" />
            <span className="photo-thumb-role">{PHOTO_ROLE_LABELS[photo.role]}</span>
          </button>
        ))}
        {Array.from({ length: ctx.uploading }, (_, i) => (
          <span key={`uploading-${i}`} className="photo-thumb photo-thumb-pending" aria-label="Uploading photo">
            <span className="photo-loading" />
          </span>
        ))}
        {canAdd && (
          <button type="button" className="photo-thumb photo-add" onClick={() => inputRef.current?.click()}>
            <span aria-hidden="true">＋</span>
            <span className="photo-add-label">Add photo</span>
          </button>
        )}
      </div>

      {canAdd && (
        <div className="photo-strip-footer">
          <label className="photo-strip-role">
            <span>Add as</span>
            <select value={role ?? ''} onChange={(event) => setUploadRole(event.target.value as PhotoRole)}>
              {addable.map((r) => (
                <option key={r} value={r}>
                  {PHOTO_ROLE_LABELS[r]}
                </option>
              ))}
            </select>
          </label>
          <span className="photo-strip-hint muted">Drop or paste images here</span>
        </div>
      )}
      {ctx.error && <p className="photo-error" role="alert">{ctx.error}</p>}

      <input
        ref={inputRef}
        type="file"
        accept="image/*"
        capture="environment"
        multiple
        hidden
        onChange={(event) => {
          send(imageFiles(event.target.files));
          event.target.value = '';
        }}
      />
    </section>
  );
}
