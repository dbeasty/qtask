/**
 * The outbox's on-device storage: a JSON index plus the image files, all under the document
 * directory (which the OS does not clear, unlike the cache) so they survive restarts.
 */

import * as Crypto from 'expo-crypto';
import { Directory, File, Paths } from 'expo-file-system';
import type { OutboxDeps, OutboxEntry } from './outbox';
import { uploadAttachmentFiles } from './photoApi';

const dir = () => new Directory(Paths.document, 'photo-outbox');
const index = () => new File(dir(), 'outbox.json');

function ensureDir(): Directory {
  const directory = dir();
  if (!directory.exists) directory.create({ intermediates: true, idempotent: true });
  return directory;
}

/** Moves a freshly rendered file (in the cache) into the outbox so it outlives the cache. */
export function adoptFile(uri: string, name: string): string {
  const target = new File(ensureDir(), name);
  if (target.exists) target.delete();
  new File(uri).moveSync(target);
  return target.uri;
}

export const nativeOutboxDeps: OutboxDeps = {
  async load() {
    const file = index();
    if (!file.exists) return [];
    const parsed = JSON.parse(await file.text()) as unknown;
    if (!Array.isArray(parsed)) return [];
    // iOS gives the app's folder a new path on an update, so a stored absolute URI only tells
    // the file's name; the folder is wherever it is now.
    const here = (uri: string) => new File(dir(), uri.slice(uri.lastIndexOf('/') + 1)).uri;
    return (
      (parsed as OutboxEntry[])
        .map((entry) => ({ ...entry, photoUri: here(entry.photoUri), thumbUri: here(entry.thumbUri) }))
        // Entries whose files are gone (restored from a backup without them) cannot be sent.
        .filter((entry) => new File(entry.photoUri).exists)
    );
  },
  async save(entries) {
    ensureDir();
    const file = index();
    if (!file.exists) file.create();
    file.write(JSON.stringify(entries));
  },
  upload(entry) {
    return uploadAttachmentFiles(entry.taskId, entry);
  },
  async discardFiles(entry) {
    for (const uri of [entry.photoUri, entry.thumbUri]) {
      const file = new File(uri);
      if (file.exists) file.delete();
    }
  },
  now: () => Date.now(),
  newId: () => Crypto.randomUUID(),
};
