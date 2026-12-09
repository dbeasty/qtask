import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { inflateSync } from 'node:zlib';
import { imageDimensions, sniffImageType, stripImageMetadata } from '../src/utils/images.ts';
import { jpegWithExif, pngWithText, SECRET, webpWithExif } from './helpers/testImages.ts';

const has = (buffer: Buffer, text: string) => buffer.includes(Buffer.from(text));

describe('image metadata stripping', () => {
  it('sniffs by content, not by name', () => {
    assert.equal(sniffImageType(jpegWithExif()), 'image/jpeg');
    assert.equal(sniffImageType(pngWithText()), 'image/png');
    assert.equal(sniffImageType(webpWithExif()), 'image/webp');
    assert.equal(sniffImageType(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')), null);
    assert.equal(sniffImageType(Buffer.from('GIF89a......')), null);
    assert.equal(sniffImageType(Buffer.alloc(0)), null);
  });

  it('removes EXIF/GPS, XMP, IPTC and comments from a JPEG and keeps the image data', () => {
    const original = jpegWithExif(640, 480);
    assert.ok(has(original, SECRET));
    const stripped = stripImageMetadata(original, 'image/jpeg');
    assert.ok(!has(stripped, SECRET), 'no metadata left');
    assert.ok(!has(stripped, 'Exif\0'), 'no EXIF segment');
    assert.ok(has(stripped, 'JFIF'), 'JFIF kept');
    assert.ok(has(stripped, 'ICC_PROFILE'), 'colour profile kept');
    assert.deepEqual([...stripped.subarray(0, 2)], [0xff, 0xd8]);
    assert.deepEqual([...stripped.subarray(-2)], [0xff, 0xd9]);
    // The scan (with its stuffed byte and restart marker) is byte-for-byte the same.
    const scan = Buffer.from([0x12, 0x34, 0xff, 0x00, 0x56, 0xff, 0xd0, 0x78, 0x9a, 0xff, 0xd9]);
    assert.ok(stripped.subarray(-scan.length).equals(scan));
    assert.deepEqual(imageDimensions(stripped, 'image/jpeg'), { width: 640, height: 480 });
    // Idempotent.
    assert.ok(stripImageMetadata(stripped, 'image/jpeg').equals(stripped));
  });

  it('removes text and EXIF chunks from a PNG and keeps it decodable', () => {
    const stripped = stripImageMetadata(pngWithText(3, 2), 'image/png');
    assert.ok(!has(stripped, SECRET));
    assert.ok(!has(stripped, 'tEXt') && !has(stripped, 'eXIf') && !has(stripped, 'iTXt'));
    assert.deepEqual(imageDimensions(stripped, 'image/png'), { width: 3, height: 2 });
    // IDAT still inflates to the same pixels.
    const at = stripped.indexOf('IDAT');
    const length = stripped.readUInt32BE(at - 4);
    assert.equal(inflateSync(stripped.subarray(at + 4, at + 4 + length)).length, (3 * 3 + 1) * 2);
  });

  it('removes EXIF and XMP chunks from a WebP and clears their flags', () => {
    const stripped = stripImageMetadata(webpWithExif(10, 7), 'image/webp');
    assert.ok(!has(stripped, SECRET));
    assert.equal(stripped.readUInt32LE(4), stripped.length - 8, 'RIFF size matches');
    assert.equal(stripped[20]! & 0x0c, 0, 'EXIF/XMP flags cleared');
    assert.deepEqual(imageDimensions(stripped, 'image/webp'), { width: 10, height: 7 });
  });

  it('rejects a truncated JPEG instead of storing it half-stripped', () => {
    const original = jpegWithExif();
    assert.throws(() => stripImageMetadata(original.subarray(0, 30), 'image/jpeg'));
  });
});
