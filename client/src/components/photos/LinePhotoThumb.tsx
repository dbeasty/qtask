/**
 * The thumbnail next to a material line that has photos: the reference photo first ("what we're
 * getting"), tap for full screen. Renders nothing outside a TaskPhotosProvider or for a line
 * without photos, so it can sit in any list of lines.
 */

import { useMemo } from 'react';
import { PHOTO_ROLE_LABELS } from '../../types';
import { AuthedImage } from './AuthedImage';
import { useTaskPhotos } from './TaskPhotosContext';

export function LinePhotoThumb({ lineId, className }: { lineId?: string; className?: string }) {
  const ctx = useTaskPhotos();
  const photos = useMemo(() => {
    if (!ctx || !lineId) return [];
    const mine = ctx.photos.filter((photo) => photo.materialLineId === lineId);
    // Reference photos first, then in the order they were taken.
    return [...mine.filter((p) => p.role === 'reference'), ...mine.filter((p) => p.role !== 'reference')];
  }, [ctx, lineId]);

  if (!ctx || photos.length === 0) return null;
  const first = photos[0]!;
  return (
    <button
      type="button"
      className={`line-photo-thumb ${className ?? ''}`}
      title={`${photos.length} photo${photos.length === 1 ? '' : 's'} — ${PHOTO_ROLE_LABELS[first.role]}`}
      aria-label={`Show ${photos.length} photo${photos.length === 1 ? '' : 's'} of this item`}
      onClick={() => ctx.openViewer(photos, 0)}
    >
      <AuthedImage url={first.thumbUrl} alt="" className="line-photo-thumb-image" />
      {photos.length > 1 && <span className="line-photo-thumb-count">{photos.length}</span>}
    </button>
  );
}
