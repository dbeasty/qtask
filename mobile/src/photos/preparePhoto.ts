/**
 * Resizes a picked photo on the device (docs/Shopping_Plan.md §3.5): ~1600 px long edge, JPEG
 * ~80 %, and a ~320 px thumbnail. Re-encoding converts iPhone HEIC to JPEG and leaves the camera's
 * EXIF (GPS included) behind; the server strips again as a safety net.
 */

import { fitWithin, PHOTO_JPEG_QUALITY, PHOTO_MAX_EDGE, PHOTO_THUMB_EDGE } from '@qtask/shared';
import { ImageManipulator, SaveFormat } from 'expo-image-manipulator';

export interface PreparedPhoto {
  photoUri: string;
  thumbUri: string;
  width: number;
  height: number;
}

async function render(uri: string, width: number, height: number, maxEdge: number) {
  const size = fitWithin(width, height, maxEdge);
  const context = ImageManipulator.manipulate(uri);
  if (size.width !== width || size.height !== height) context.resize({ width: size.width, height: size.height });
  const image = await context.renderAsync();
  try {
    const saved = await image.saveAsync({ format: SaveFormat.JPEG, compress: PHOTO_JPEG_QUALITY });
    return { uri: saved.uri, width: saved.width, height: saved.height };
  } finally {
    image.release();
    context.release();
  }
}

export async function preparePhoto(asset: { uri: string; width: number; height: number }): Promise<PreparedPhoto> {
  const photo = await render(asset.uri, asset.width, asset.height, PHOTO_MAX_EDGE);
  const thumb = await render(asset.uri, asset.width, asset.height, PHOTO_THUMB_EDGE);
  return { photoUri: photo.uri, thumbUri: thumb.uri, width: photo.width, height: photo.height };
}
