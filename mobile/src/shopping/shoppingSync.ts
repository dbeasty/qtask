/**
 * Wires the shopping outbox into the app: one queue saved in AsyncStorage, replayed when
 * the app starts, when the network comes back, when the app returns to the foreground, after
 * every new change, and on a backoff timer while ops are stuck on temporary errors.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import type { MaterialLineCreate, MaterialLinePatch, Task } from '@qtask/shared';
import { onlineManager, type QueryClient } from '@tanstack/react-query';
import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { AppState } from 'react-native';
import { addMaterial, deleteMaterial, patchMaterial } from '../api/client';
import { dataMode } from '../local/mode';
import { newTempId, Outbox, type FlushResult, type OutboxTransport } from './outbox';

export const shoppingOutbox = new Outbox(AsyncStorage);

const transport: OutboxTransport = {
  add: (taskId, body, path) => addMaterial(taskId, body, path),
  patch: (taskId, lineId, body, path) => patchMaterial(taskId, lineId, body, path),
  remove: (taskId, lineId, path) => deleteMaterial(taskId, lineId, path),
};

let queryClientRef: QueryClient | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let retryDelay = 2_000;
const MAX_RETRY_DELAY = 60_000;
let started = false;

/** Replays the queue now (no-op while offline, unless the list lives on this device). */
export async function flushShoppingOutbox(): Promise<FlushResult | null> {
  if (dataMode() !== 'local' && !onlineManager.isOnline()) return null;
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  const touched = new Set<string>();
  const result = await shoppingOutbox.flush(transport, (op, res) => {
    touched.add(op.taskId);
    queryClientRef?.setQueryData<Task>(['task', op.taskId], res.task);
  });
  if (result.sent > 0 || result.dropped > 0) {
    // Lists and project rollups show progress and costs derived from the lines.
    void queryClientRef?.invalidateQueries({ queryKey: ['tasks'] });
    void queryClientRef?.invalidateQueries({ queryKey: ['projects'] });
    if (result.dropped > 0) {
      for (const taskId of touched) void queryClientRef?.invalidateQueries({ queryKey: ['task', taskId] });
    }
  }
  if (result.blocked) {
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void flushShoppingOutbox();
    }, retryDelay);
    retryDelay = Math.min(retryDelay * 2, MAX_RETRY_DELAY);
  } else {
    retryDelay = 2_000;
  }
  return result;
}

/** Call once at app start. Loads the saved queue and starts replaying it. */
export function startShoppingOutbox(queryClient: QueryClient): () => void {
  queryClientRef = queryClient;
  if (started) return () => {};
  started = true;
  void shoppingOutbox.load().then(() => flushShoppingOutbox());
  const unsubscribeOnline = onlineManager.subscribe((online) => {
    if (online) {
      retryDelay = 2_000;
      void flushShoppingOutbox();
    }
  });
  const appState = AppState.addEventListener('change', (state) => {
    if (state === 'active') void flushShoppingOutbox();
  });
  return () => {
    started = false;
    unsubscribeOnline();
    appState.remove();
    if (retryTimer) clearTimeout(retryTimer);
  };
}

export function useOutboxSnapshot() {
  return useSyncExternalStore(shoppingOutbox.subscribe, shoppingOutbox.getSnapshot, shoppingOutbox.getSnapshot);
}

/** Item actions for one task. Each change is queued (and saved) first, then sent. */
export function useShoppingActions(taskId: string) {
  const run = useCallback(async (p: Promise<void>) => {
    await p;
    void flushShoppingOutbox();
  }, []);

  const add = useCallback(
    (body: MaterialLineCreate, path?: string[]) =>
      run(shoppingOutbox.enqueue({ type: 'add', taskId, path, lineId: newTempId(), body })),
    [run, taskId]
  );
  const patch = useCallback(
    (lineId: string, body: MaterialLinePatch, path?: string[]) =>
      run(shoppingOutbox.enqueue({ type: 'patch', taskId, path, lineId, body })),
    [run, taskId]
  );
  const remove = useCallback(
    (lineId: string, path?: string[]) => run(shoppingOutbox.enqueue({ type: 'delete', taskId, path, lineId })),
    [run, taskId]
  );

  return useMemo(() => ({ add, patch, remove }), [add, patch, remove]);
}
