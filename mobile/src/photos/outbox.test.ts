import type { Attachment } from '@qtask/shared';
import { isPermanentFailure, PhotoOutbox, retryDelay, type OutboxDeps, type OutboxEntry } from './outbox';

class HttpError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

/** A device: storage that outlives an outbox instance (an app restart), a clock and a scripted server. */
function device() {
  let stored: OutboxEntry[] = [];
  let clock = 1_000;
  let ids = 0;
  const files = new Set<string>();
  const responses: Array<'ok' | 'offline' | number> = [];
  const uploads: string[] = [];
  const deps = (): OutboxDeps => ({
    load: async () => JSON.parse(JSON.stringify(stored)),
    save: async (entries) => {
      stored = JSON.parse(JSON.stringify(entries));
    },
    upload: async (entry) => {
      const next = responses.shift() ?? 'ok';
      if (next === 'offline') throw new HttpError('Network request failed', 0);
      if (typeof next === 'number') throw new HttpError(`HTTP ${next}`, next);
      uploads.push(entry.id);
      return { _id: `att-${entry.id}`, taskId: entry.taskId } as Attachment;
    },
    discardFiles: async (entry) => {
      files.delete(entry.photoUri);
      files.delete(entry.thumbUri);
    },
    now: () => clock,
    newId: () => `e${++ids}`,
  });
  const add = (outbox: PhotoOutbox, n: number) => {
    files.add(`file://p${n}.jpg`);
    files.add(`file://p${n}.thumb.jpg`);
    return outbox.add({
      taskId: 't1',
      role: 'purchased',
      subtaskPath: [],
      photoUri: `file://p${n}.jpg`,
      thumbUri: `file://p${n}.thumb.jpg`,
      width: 1600,
      height: 1200,
    });
  };
  return {
    deps,
    add,
    files,
    responses,
    uploads,
    stored: () => stored,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

describe('photo outbox', () => {
  it('keeps photos taken with no signal, across a restart, and sends them when the network is back', async () => {
    const phone = device();
    const first = new PhotoOutbox(phone.deps());
    phone.responses.push('offline');
    await phone.add(first, 1);
    await phone.add(first, 2);
    const offline = await first.flush();
    expect(offline.uploaded).toBe(0);
    expect(phone.stored()).toHaveLength(2);
    expect(phone.stored()[0]!.attempts).toBe(1);
    expect(phone.stored()[0]!.lastError).toMatch(/Network/);
    // Only the first was tried: with no response at all, the rest would fail the same way.
    expect(phone.stored()[1]!.attempts).toBe(0);

    // The app is killed and started again later, with signal.
    const second = new PhotoOutbox(phone.deps());
    await second.init();
    expect(second.entries()).toHaveLength(2);
    phone.advance(retryDelay(1));
    const uploaded: string[] = [];
    second.onUploaded((entry, attachment) => uploaded.push(`${entry.id}->${attachment._id}`));
    const online = await second.flush();
    expect(online.uploaded).toBe(2);
    expect(uploaded).toEqual(['e1->att-e1', 'e2->att-e2']);
    expect(phone.stored()).toHaveLength(0);
    expect(phone.files.size).toBe(0);
  });

  it('backs off after a server error and retries when due', async () => {
    const phone = device();
    const outbox = new PhotoOutbox(phone.deps());
    phone.responses.push(503);
    await phone.add(outbox, 1);
    await outbox.flush();
    expect(phone.uploads).toHaveLength(0);
    const waiting = await outbox.flush();
    expect(waiting).toEqual({ uploaded: 0, failed: 0, waiting: 1 });
    expect(phone.uploads).toHaveLength(0);
    phone.advance(retryDelay(1) + 1);
    await outbox.flush();
    expect(phone.uploads).toEqual(['e1']);
  });

  it('stops retrying what the server refuses for good, keeps it to show why, and lets the user discard it', async () => {
    const phone = device();
    const outbox = new PhotoOutbox(phone.deps());
    phone.responses.push(403);
    await phone.add(outbox, 1);
    const result = await outbox.flush();
    expect(result.failed).toBe(1);
    expect(outbox.entries()[0]).toMatchObject({ failed: true, lastError: 'HTTP 403' });
    phone.advance(60 * 60_000);
    await outbox.flush();
    expect(phone.uploads).toHaveLength(0);
    await outbox.discard('e1');
    expect(outbox.entries()).toHaveLength(0);
    expect(phone.files.size).toBe(0);
  });

  it('runs one flush at a time', async () => {
    const phone = device();
    const outbox = new PhotoOutbox(phone.deps());
    await phone.add(outbox, 1);
    await Promise.all([outbox.flush(), outbox.flush(), outbox.flush()]);
    expect(phone.uploads).toEqual(['e1']);
  });

  it('classifies failures', () => {
    expect(isPermanentFailure({ status: 0 })).toBe(false);
    expect(isPermanentFailure(new Error('boom'))).toBe(false);
    expect(isPermanentFailure({ status: 401 })).toBe(false);
    expect(isPermanentFailure({ status: 429 })).toBe(false);
    expect(isPermanentFailure({ status: 500 })).toBe(false);
    expect(isPermanentFailure({ status: 403 })).toBe(true);
    expect(isPermanentFailure({ status: 413 })).toBe(true);
    expect(isPermanentFailure({ status: 415 })).toBe(true);
    expect(retryDelay(1)).toBe(15_000);
    expect(retryDelay(20)).toBe(10 * 60_000);
  });
});
