/**
 * Resizes a picked or pasted image in the browser before upload (docs/Shopping_Plan.md §3.5):
 * ~1600 px long edge as JPEG ~80 %, plus a ~320 px thumbnail. Re-encoding through a canvas also
 * drops the camera's EXIF (GPS included); the server strips again as a safety net.
 */

import { fitWithin, PHOTO_JPEG_QUALITY, PHOTO_MAX_EDGE, PHOTO_THUMB_EDGE } from '@qtask/shared';

export interface PreparedPhoto {
  photo: Blob;
  thumb: Blob;
  width: number;
  height: number;
}

type Source = { image: CanvasImageSource; width: number; height: number; close?: () => void };

async function decode(file: Blob): Promise<Source> {
  if (typeof createImageBitmap === 'function') {
    try {
      // `from-image` applies the EXIF orientation, so a portrait phone photo stays upright.
      const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
      return { image: bitmap, width: bitmap.width, height: bitmap.height, close: () => bitmap.close() };
    } catch {
      // Fall through to <img>, which some browsers decode more formats with.
    }
  }
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.decoding = 'async';
    img.src = url;
    await img.decode();
    return { image: img, width: img.naturalWidth, height: img.naturalHeight };
  } catch {
    throw new Error('This file is not an image the browser can read');
  } finally {
    URL.revokeObjectURL(url);
  }
}

function encode(source: Source, maxEdge: number): Promise<Blob> {
  const size = fitWithin(source.width, source.height, maxEdge);
  const canvas = document.createElement('canvas');
  canvas.width = size.width;
  canvas.height = size.height;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Canvas is not available');
  // JPEG has no alpha: paint transparent areas (screenshots, PNGs) white rather than black.
  context.fillStyle = '#fff';
  context.fillRect(0, 0, size.width, size.height);
  context.imageSmoothingQuality = 'high';
  context.drawImage(source.image, 0, 0, size.width, size.height);
  return new Promise((resolve, reject) =>
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('Could not encode the photo'))),
      'image/jpeg',
      PHOTO_JPEG_QUALITY
    )
  );
}

export async function preparePhoto(file: Blob): Promise<PreparedPhoto> {
  const source = await decode(file);
  try {
    const [photo, thumb] = await Promise.all([encode(source, PHOTO_MAX_EDGE), encode(source, PHOTO_THUMB_EDGE)]);
    const size = fitWithin(source.width, source.height, PHOTO_MAX_EDGE);
    return { photo, thumb, width: size.width, height: size.height };
  } finally {
    source.close?.();
  }
}

/** The image files among dropped or pasted items. */
export function imageFiles(list: FileList | DataTransferItemList | null | undefined): File[] {
  if (!list) return [];
  const files: File[] = [];
  for (const entry of Array.from(list as ArrayLike<File | DataTransferItem>)) {
    const file = entry instanceof File ? entry : entry.kind === 'file' ? entry.getAsFile() : null;
    if (file && file.type.startsWith('image/')) files.push(file);
  }
  return files;
}
