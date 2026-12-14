/**
 * The server's sync modules keep small state files (paired peers, sync records, settings)
 * through `node:fs`. On the phone `node:fs` is the shim in src/shims/fs.ts; this binds its
 * backend to the device's KDB, one document per path in the `_files` collection, so that
 * state lives in the same durable database as the data it describes.
 */

import { setFsBackend } from '../shims/fs';
import { kdb } from '../../modules/qtask-native';

const FILES = '_files';

type FileDoc = { _id: string; data: string };

export async function bindFsToKdb(): Promise<void> {
  const preload = await kdb.scan<FileDoc>(FILES);
  setFsBackend(
    {
      async read(path) {
        const d = await kdb.get<FileDoc>(FILES, path);
        return d ? d.data : null;
      },
      async write(path, data) {
        await kdb.put(FILES, path, { _id: path, data });
      },
      async remove(path) {
        await kdb.delete(FILES, path);
      },
    },
    preload.map((d) => [d._id, d.data] as [string, string]),
  );
}

export async function readJsonFile<T>(path: string): Promise<T | null> {
  const d = await kdb.get<FileDoc>(FILES, path);
  if (!d) return null;
  try {
    return JSON.parse(d.data) as T;
  } catch {
    return null;
  }
}

export async function writeJsonFile(path: string, value: unknown): Promise<void> {
  await kdb.put(FILES, path, { _id: path, data: JSON.stringify(value) });
}
