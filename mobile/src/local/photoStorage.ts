/**
 * Photo bytes on the phone: the server's `ObjectStorage` over files in the app's document
 * directory (which iOS never clears, unlike the cache). The sync layer (src/sync/blobs.ts)
 * reads and fills it by the storage keys the `attachments` documents carry.
 *
 * Keys come from other devices' documents, so they are checked against the server's key
 * pattern before they touch the file system.
 */

import { Directory, File, Paths } from 'expo-file-system';
import { assertSafeStorageKey, type ObjectStorage, type StoredObject } from '@qtask/server/services/storage/types';

const ROOT = 'photos';
const PREFIX = 'attachments/';

function contentTypeOf(key: string): string {
  if (/\.png$/i.test(key)) return 'image/png';
  if (/\.webp$/i.test(key)) return 'image/webp';
  return 'image/jpeg';
}

/** The file a key is kept in. The key's own folder is dropped: every photo is an attachment. */
function nameOf(key: string): string {
  assertSafeStorageKey(key);
  if (!key.startsWith(PREFIX)) throw new Error('Invalid storage key');
  return key.slice(PREFIX.length);
}

export class PhoneObjectStorage implements ObjectStorage {
  private root(): Directory {
    const dir = new Directory(Paths.document, ROOT);
    if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
    return dir;
  }

  private file(key: string): File {
    return new File(this.root(), nameOf(key));
  }

  async put(key: string, body: Buffer, _contentType: string): Promise<void> {
    const name = nameOf(key);
    // Written beside and moved into place, so a kill half way never leaves a cut-off photo
    // under its real name.
    const part = new File(this.root(), `${name}.part`);
    if (part.exists) part.delete();
    part.create();
    part.write(new Uint8Array(body.buffer, body.byteOffset, body.byteLength));
    const target = new File(this.root(), name);
    if (target.exists) target.delete();
    part.moveSync(target);
  }

  async get(key: string): Promise<StoredObject | null> {
    const file = this.file(key);
    if (!file.exists) return null;
    return { body: Buffer.from(await file.bytes()), contentType: contentTypeOf(key) };
  }

  async has(key: string): Promise<boolean> {
    return this.file(key).exists;
  }

  async delete(key: string): Promise<void> {
    const file = this.file(key);
    if (file.exists) file.delete();
  }

  /** A file URI for <Image>, when the bytes are here. */
  uri(key: string): string | null {
    try {
      const file = this.file(key);
      return file.exists ? file.uri : null;
    } catch {
      return null; // not a key this storage holds
    }
  }

  /** Removes files no key in `keep` names: photos deleted here or on another device. */
  async sweep(keep: ReadonlySet<string>): Promise<number> {
    const names = new Set<string>();
    for (const key of keep) {
      try {
        names.add(nameOf(key));
      } catch {
        /* not a key this storage holds */
      }
    }
    let removed = 0;
    for (const entry of this.root().list()) {
      if (!(entry instanceof File) || names.has(entry.name)) continue;
      entry.delete();
      removed += 1;
    }
    return removed;
  }
}

export const photoStorage = new PhoneObjectStorage();
