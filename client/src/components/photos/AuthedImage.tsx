import { useEffect, useState } from 'react';
import { loadImageUrl } from '../../api/attachments';

/** An <img> for an authenticated photo URL: fetched with the session token, shown via an object URL. */
export function AuthedImage({ url, alt, className }: { url: string; alt: string; className?: string }) {
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setFailed(false);
    loadImageUrl(url)
      .then((objectUrl) => {
        if (!cancelled) setSrc(objectUrl);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [url]);

  if (failed) return <span className={`photo-missing ${className ?? ''}`} role="img" aria-label={`${alt} (not available)`}>?</span>;
  if (!src) return <span className={`photo-loading ${className ?? ''}`} aria-hidden="true" />;
  return <img src={src} alt={alt} className={className} draggable={false} />;
}
