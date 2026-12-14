import { useEffect, useState } from 'react';
import type { OfflineStatus } from '../local/runtime';
import { dataMode } from '../local/mode';

const runtime = () => (require('../local/runtime') as typeof import('../local/runtime')).offline;

/** Live status of offline mode (server sync, Bluetooth, peers, pairing); null when not in offline mode. */
export function useOfflineStatus(): OfflineStatus | null {
  const [status, setStatus] = useState<OfflineStatus | null>(() => (dataMode() === 'local' ? runtime().status() : null));
  useEffect(() => {
    if (dataMode() !== 'local') return;
    const rt = runtime();
    let pending = false;
    const update = () => {
      if (pending) return;
      pending = true;
      // Coalesce bursts of events (a sync round reports many) into one render.
      setTimeout(() => {
        pending = false;
        setStatus(rt.status());
      }, 100);
    };
    const unsubscribe = rt.subscribe(update);
    // Some state (pending counts, radio state) changes without an event.
    const timer = setInterval(update, 2_000);
    update();
    return () => {
      unsubscribe();
      clearInterval(timer);
    };
  }, []);
  return status;
}
