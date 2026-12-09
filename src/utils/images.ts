/**
 * Image handling that needs no native library: type sniffing, metadata stripping and reading
 * the pixel size from the header.
 *
 * Clients resize and re-encode photos before upload (docs/Shopping_Plan.md §3.5), which already
 * drops most metadata, but a camera photo carries the location it was taken at and these are
 * shared with a household or a contractor — so the server strips it again as a safety net,
 * whatever the client did. Stripping works on the container (JPEG segments, PNG chunks, WebP RIFF
 * chunks) and never re-encodes pixels.
 */

export type ImageType = 'image/png' | 'image/jpeg' | 'image/webp';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** The type the bytes really are, or null when they are not PNG, JPEG or WebP. Ignores what the client declared. */
export function sniffImageType(buffer: Buffer): ImageType | null {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(PNG_SIGNATURE)) return 'image/png';
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
}

export class ImageFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ImageFormatError';
  }
}

/** Removes EXIF (incl. GPS), XMP, IPTC, comments and text chunks. Throws ImageFormatError on a damaged file. */
export function stripImageMetadata(buffer: Buffer, type: ImageType): Buffer {
  switch (type) {
    case 'image/jpeg':
      return stripJpeg(buffer);
    case 'image/png':
      return stripPng(buffer);
    case 'image/webp':
      return stripWebp(buffer);
  }
}

/** Width and height from the header, or null when the header does not say. */
export function imageDimensions(buffer: Buffer, type: ImageType): { width: number; height: number } | null {
  try {
    switch (type) {
      case 'image/jpeg':
        return jpegDimensions(buffer);
      case 'image/png':
        return buffer.length >= 24 ? { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) } : null;
      case 'image/webp':
        return webpDimensions(buffer);
    }
  } catch {
    return null;
  }
}

// --- JPEG -------------------------------------------------------------------------------------

/**
 * APPn segments that may hold who/where/when: APP1 (EXIF, XMP), APP3-APP12, APP13 (Photoshop
 * IRB / IPTC), APP15, and COM. Kept: APP0 (JFIF), APP2 (ICC colour profile — needed to show the
 * colours right, and carries no personal data) and APP14 (Adobe — needed to decode the colour
 * transform).
 */
function dropJpegSegment(marker: number): boolean {
  if (marker === 0xfe) return true; // COM
  if (marker < 0xe0 || marker > 0xef) return false;
  return marker !== 0xe0 && marker !== 0xe2 && marker !== 0xee;
}

/** Markers with no length field. */
function standaloneJpegMarker(marker: number): boolean {
  return marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7);
}

function stripJpeg(buffer: Buffer): Buffer {
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) throw new ImageFormatError('Not a JPEG');
  const parts: Buffer[] = [buffer.subarray(0, 2)];
  let offset = 2;
  while (offset < buffer.length) {
    if (buffer[offset] !== 0xff) throw new ImageFormatError('Damaged JPEG: expected a marker');
    // Fill bytes (0xFF padding) before a marker are allowed.
    let markerAt = offset;
    while (markerAt + 1 < buffer.length && buffer[markerAt + 1] === 0xff) markerAt++;
    const marker = buffer[markerAt + 1];
    if (marker === undefined) throw new ImageFormatError('Damaged JPEG: truncated');
    if (marker === 0xd9) {
      parts.push(buffer.subarray(markerAt, markerAt + 2));
      offset = markerAt + 2;
      break;
    }
    if (standaloneJpegMarker(marker)) {
      parts.push(buffer.subarray(markerAt, markerAt + 2));
      offset = markerAt + 2;
      continue;
    }
    if (markerAt + 4 > buffer.length) throw new ImageFormatError('Damaged JPEG: truncated segment');
    const length = buffer.readUInt16BE(markerAt + 2);
    const end = markerAt + 2 + length;
    if (length < 2 || end > buffer.length) throw new ImageFormatError('Damaged JPEG: bad segment length');
    if (marker === 0xda) {
      // Start of scan: entropy-coded data follows; everything from here is image data.
      // (Metadata segments after the first scan are rare; progressive files interleave only
      // tables and scans, which we keep.) Scan the rest for metadata segments between scans.
      parts.push(...stripAfterScan(buffer, markerAt));
      offset = buffer.length;
      break;
    }
    if (!dropJpegSegment(marker)) parts.push(buffer.subarray(markerAt, end));
    offset = end;
  }
  if (offset < buffer.length) parts.push(buffer.subarray(offset)); // trailing bytes after EOI
  return Buffer.concat(parts);
}

/**
 * From a SOS marker to the end: copies entropy-coded data as is, and between scans (progressive
 * JPEG) drops metadata segments the same way as in the header.
 */
function stripAfterScan(buffer: Buffer, sosAt: number): Buffer[] {
  const parts: Buffer[] = [];
  let copyFrom = sosAt;
  let offset = sosAt + 2 + buffer.readUInt16BE(sosAt + 2);
  while (offset + 1 < buffer.length) {
    if (buffer[offset] !== 0xff) {
      offset++;
      continue;
    }
    const marker = buffer[offset + 1]!;
    // Stuffed zero, restart markers and fill bytes are part of the entropy-coded data.
    if (marker === 0x00 || marker === 0xff || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += marker === 0xff ? 1 : 2;
      continue;
    }
    if (marker === 0xd9) break;
    if (offset + 4 > buffer.length) break;
    const length = buffer.readUInt16BE(offset + 2);
    const end = offset + 2 + length;
    if (length < 2 || end > buffer.length) break;
    if (dropJpegSegment(marker)) {
      parts.push(buffer.subarray(copyFrom, offset));
      copyFrom = end;
    }
    offset = end;
  }
  parts.push(buffer.subarray(copyFrom));
  return parts;
}

function jpegDimensions(buffer: Buffer): { width: number; height: number } | null {
  let offset = 2;
  while (offset + 4 <= buffer.length) {
    if (buffer[offset] !== 0xff) return null;
    const marker = buffer[offset + 1]!;
    if (marker === 0xff) {
      offset++;
      continue;
    }
    if (standaloneJpegMarker(marker)) {
      offset += 2;
      continue;
    }
    const length = buffer.readUInt16BE(offset + 2);
    // SOF0-SOF15 except DHT (C4), JPG (C8) and DAC (CC).
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (offset + 9 > buffer.length) return null;
      return { height: buffer.readUInt16BE(offset + 5), width: buffer.readUInt16BE(offset + 7) };
    }
    if (marker === 0xda) return null;
    offset += 2 + length;
  }
  return null;
}

// --- PNG --------------------------------------------------------------------------------------

/** Text and EXIF chunks; tIME is when it was last modified. */
const PNG_DROP = new Set(['eXIf', 'tEXt', 'zTXt', 'iTXt', 'tIME']);

function stripPng(buffer: Buffer): Buffer {
  const parts: Buffer[] = [buffer.subarray(0, 8)];
  let offset = 8;
  while (offset < buffer.length) {
    if (offset + 12 > buffer.length) throw new ImageFormatError('Damaged PNG: truncated chunk');
    const length = buffer.readUInt32BE(offset);
    const type = buffer.subarray(offset + 4, offset + 8).toString('latin1');
    const end = offset + 12 + length;
    if (end > buffer.length) throw new ImageFormatError('Damaged PNG: bad chunk length');
    if (!PNG_DROP.has(type)) parts.push(buffer.subarray(offset, end));
    offset = end;
    if (type === 'IEND') break;
  }
  return Buffer.concat(parts);
}

// --- WebP -------------------------------------------------------------------------------------

const VP8X_EXIF_FLAG = 0x08;
const VP8X_XMP_FLAG = 0x04;

function stripWebp(buffer: Buffer): Buffer {
  if (buffer.length < 12) throw new ImageFormatError('Damaged WebP');
  const chunks: Buffer[] = [];
  let offset = 12;
  const riffEnd = Math.min(buffer.length, 8 + buffer.readUInt32LE(4));
  while (offset + 8 <= riffEnd) {
    const fourcc = buffer.subarray(offset, offset + 4).toString('latin1');
    const size = buffer.readUInt32LE(offset + 4);
    const end = offset + 8 + size + (size & 1);
    if (offset + 8 + size > buffer.length) throw new ImageFormatError('Damaged WebP: bad chunk size');
    const chunk = Buffer.from(buffer.subarray(offset, Math.min(end, buffer.length)));
    if (fourcc === 'EXIF' || fourcc === 'XMP ') {
      offset = end;
      continue;
    }
    if (fourcc === 'VP8X' && chunk.length >= 9) chunk[8] = chunk[8]! & ~(VP8X_EXIF_FLAG | VP8X_XMP_FLAG);
    chunks.push(chunk);
    offset = end;
  }
  const body = Buffer.concat(chunks);
  const header = Buffer.alloc(12);
  header.write('RIFF', 0, 'latin1');
  header.writeUInt32LE(body.length + 4, 4);
  header.write('WEBP', 8, 'latin1');
  return Buffer.concat([header, body]);
}

function webpDimensions(buffer: Buffer): { width: number; height: number } | null {
  if (buffer.length < 30) return null;
  const fourcc = buffer.subarray(12, 16).toString('latin1');
  if (fourcc === 'VP8X') {
    return { width: 1 + buffer.readUIntLE(24, 3), height: 1 + buffer.readUIntLE(27, 3) };
  }
  if (fourcc === 'VP8 ') {
    return { width: buffer.readUInt16LE(26) & 0x3fff, height: buffer.readUInt16LE(28) & 0x3fff };
  }
  if (fourcc === 'VP8L') {
    const bits = buffer.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  return null;
}
