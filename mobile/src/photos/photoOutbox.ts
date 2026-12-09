/**
 * The app-wide outbox instance: loads what a previous run left behind, and uploads whenever the
 * network or the app comes back (NetInfo / AppState), plus a slow timer for backed-off retries.
 */

import NetInfo from '@react-native-community/netinfo';
import { AppState } from 'react-native';
import { useSyncExternalStore } from 'react';
import { PhotoOutbox, type NewOutboxEntry, type OutboxEntry } from './outbox';
import { adoptFile, nativeOutboxDeps } from './outboxStore';
import type { PreparedPhoto } from './preparePhoto';

let instance: PhotoOutbox | null = null;

export function getPhotoOutbox(): PhotoOutbox {
  if (!instance) {
    const outbox = new PhotoOutbox(nativeOutboxDeps);
    instance = outbox;
    const flush = () => void outbox.flush().catch(() => undefined);
    void outbox.init().then(flush);
    NetInfo.addEventListener((state) => {
      if (state.isConnected && state.isInternetReachable !== false) flush();
    });
    AppState.addEventListener('change', (status) => {
      if (status === 'active') flush();
    });
    setInterval(() => {
      if (outbox.entries().some((e) => !e.failed)) flush();
    }, 30_000);
  }
  return instance;
}

/** Queues a prepared photo for upload and tries to send it straight away. */
export async function queuePhoto(
  prepared: PreparedPhoto,
  meta: Omit<NewOutboxEntry, 'photoUri' | 'thumbUri' | 'width' | 'height'>
): Promise<OutboxEntry> {
  const outbox = getPhotoOutbox();
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const entry = await outbox.add({
    ...meta,
    photoUri: adoptFile(prepared.photoUri, `${stamp}.jpg`),
    thumbUri: adoptFile(prepared.thumbUri, `${stamp}.thumb.jpg`),
    width: prepared.width,
    height: prepared.height,
  });
  void outbox.flush().catch(() => undefined);
  return entry;
}

/** The outbox entries of one task, live. */
export function useOutboxEntries(taskId: string): OutboxEntry[] {
  const outbox = getPhotoOutbox();
  const all = useSyncExternalStore(
    (listener) => outbox.subscribe(listener),
    () => outbox.entries()
  );
  return all.filter((entry) => entry.taskId === taskId);
}
