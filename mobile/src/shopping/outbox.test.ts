import type { MaterialChangeResult, Task } from '@qtask/shared';
import { isRetryableError, isTempId, newTempId, Outbox, type OutboxStorage, type OutboxTransport } from './outbox';

class MemoryStorage implements OutboxStorage {
  data = new Map<string, string>();
  async getItem(key: string) {
    return this.data.get(key) ?? null;
  }
  async setItem(key: string, value: string) {
    this.data.set(key, value);
  }
}

class HttpError extends Error {
  constructor(message: string, public status: number) {
    super(message);
  }
}

const task = { _id: 't1' } as Task;

/** Records calls; `failNext` makes the next call(s) throw. */
function fakeTransport() {
  const calls: string[] = [];
  const failures: unknown[] = [];
  let nextId = 1;
  const result = (lineId: string): MaterialChangeResult => ({ task, lineId });
  const maybeFail = () => {
    if (failures.length) throw failures.shift();
  };
  const transport: OutboxTransport = {
    add: async (taskId, body, path) => {
      maybeFail();
      const id = `real${nextId++}`;
      calls.push(`add ${taskId} ${body.description}${path?.length ? ` @${path.join(',')}` : ''} -> ${id}`);
      return result(id);
    },
    patch: async (taskId, lineId, body) => {
      maybeFail();
      calls.push(`patch ${taskId} ${lineId} ${JSON.stringify(body)}`);
      return result(lineId);
    },
    remove: async (taskId, lineId) => {
      maybeFail();
      calls.push(`delete ${taskId} ${lineId}`);
      return result(lineId);
    },
  };
  return { transport, calls, failNext: (e: unknown) => failures.push(e) };
}

describe('Outbox', () => {
  it('replays ops in order and empties the queue', async () => {
    const outbox = new Outbox(new MemoryStorage());
    const { transport, calls } = fakeTransport();
    await outbox.enqueue({ type: 'patch', taskId: 't1', lineId: 'a', body: { status: 'purchased' } });
    await outbox.enqueue({ type: 'patch', taskId: 't1', lineId: 'b', body: { status: 'skipped' } });
    await outbox.enqueue({ type: 'delete', taskId: 't1', lineId: 'c' });

    const result = await outbox.flush(transport);

    expect(result).toEqual({ sent: 3, dropped: 0, blocked: false, remaining: 0 });
    expect(calls).toEqual([
      'patch t1 a {"status":"purchased"}',
      'patch t1 b {"status":"skipped"}',
      'delete t1 c',
    ]);
    expect(outbox.ops).toHaveLength(0);
  });

  it('survives a restart: a new Outbox on the same storage replays what was queued', async () => {
    const storage = new MemoryStorage();
    const first = new Outbox(storage);
    await first.enqueue({ type: 'patch', taskId: 't1', lineId: 'a', body: { status: 'purchased' } });
    await first.enqueue({ type: 'add', taskId: 't1', lineId: 'tmp_x', body: { description: 'Milk' } });

    const second = new Outbox(storage);
    await second.load();
    expect(second.ops.map((o) => o.type)).toEqual(['patch', 'add']);

    const { transport, calls } = fakeTransport();
    await second.flush(transport);
    expect(calls).toEqual(['patch t1 a {"status":"purchased"}', 'add t1 Milk -> real1']);
  });

  it('keeps the saved queue when something is enqueued before load() was called', async () => {
    const storage = new MemoryStorage();
    await new Outbox(storage).enqueue({ type: 'delete', taskId: 't1', lineId: 'old' });

    const restarted = new Outbox(storage);
    await restarted.enqueue({ type: 'delete', taskId: 't1', lineId: 'new' });
    expect(restarted.ops.map((o) => o.lineId)).toEqual(['old', 'new']);
    expect(JSON.parse(storage.data.get('qtask_shopping_outbox_v1')!).ops).toHaveLength(2);
  });

  it('stops on a network error, keeps the op, and resumes in order on the next flush', async () => {
    const outbox = new Outbox(new MemoryStorage());
    const { transport, calls, failNext } = fakeTransport();
    await outbox.enqueue({ type: 'patch', taskId: 't1', lineId: 'a', body: { status: 'purchased' } });
    await outbox.enqueue({ type: 'patch', taskId: 't1', lineId: 'b', body: { status: 'purchased' } });

    failNext(new TypeError('Network request failed'));
    const blocked = await outbox.flush(transport);
    expect(blocked).toEqual({ sent: 0, dropped: 0, blocked: true, remaining: 2 });
    expect(outbox.ops[0]!.attempts).toBe(1);
    expect(calls).toEqual([]);

    const resumed = await outbox.flush(transport);
    expect(resumed.sent).toBe(2);
    expect(calls).toEqual(['patch t1 a {"status":"purchased"}', 'patch t1 b {"status":"purchased"}']);
  });

  it.each([401, 429, 500, 503])('treats HTTP %i as temporary', async (status) => {
    const outbox = new Outbox(new MemoryStorage());
    const { transport, failNext } = fakeTransport();
    await outbox.enqueue({ type: 'delete', taskId: 't1', lineId: 'a' });
    failNext(new HttpError('nope', status));
    expect((await outbox.flush(transport)).blocked).toBe(true);
    expect(outbox.ops).toHaveLength(1);
  });

  it('drops an op the server rejects for good, records the failure, and carries on', async () => {
    const outbox = new Outbox(new MemoryStorage());
    const { transport, calls, failNext } = fakeTransport();
    await outbox.enqueue({ type: 'patch', taskId: 't1', lineId: 'gone', body: { status: 'purchased' } });
    await outbox.enqueue({ type: 'patch', taskId: 't1', lineId: 'b', body: { status: 'purchased' } });

    failNext(new HttpError('Material line not found', 404));
    const result = await outbox.flush(transport);

    expect(result).toMatchObject({ sent: 1, dropped: 1, blocked: false });
    expect(calls).toEqual(['patch t1 b {"status":"purchased"}']);
    expect(outbox.failures).toHaveLength(1);
    expect(outbox.failures[0]).toMatchObject({ message: 'Material line not found', status: 404 });
    expect(outbox.failures[0]!.op.lineId).toBe('gone');

    await outbox.clearFailures();
    expect(outbox.failures).toHaveLength(0);
  });

  it('drops later ops on an item whose add was rejected', async () => {
    const outbox = new Outbox(new MemoryStorage());
    const { transport, calls, failNext } = fakeTransport();
    await outbox.enqueue({ type: 'add', taskId: 't1', lineId: 'tmp_a', body: { description: 'Milk' } });
    // Flush starts the add, so the patch cannot fold into it.
    failNext(new HttpError('Forbidden', 403));
    const flushing = outbox.flush(transport);
    await outbox.enqueue({ type: 'patch', taskId: 't1', lineId: 'tmp_a', body: { status: 'purchased' } });
    await outbox.enqueue({ type: 'patch', taskId: 't1', lineId: 'other', body: { status: 'purchased' } });
    await flushing;
    await outbox.flush(transport);

    expect(calls).toEqual(['patch t1 other {"status":"purchased"}']);
    expect(outbox.ops).toHaveLength(0);
  });

  it('rewrites later ops from the temporary id to the real one once the add lands', async () => {
    const outbox = new Outbox(new MemoryStorage());
    const { transport, calls } = fakeTransport();
    const tmp = newTempId();
    await outbox.enqueue({ type: 'add', taskId: 't1', lineId: tmp, body: { description: 'Eggs' } });
    const flushing = outbox.flush(transport); // add is now in flight
    await outbox.enqueue({ type: 'patch', taskId: 't1', lineId: tmp, body: { status: 'purchased' } });
    await flushing;
    await outbox.flush(transport);

    expect(calls).toEqual(['add t1 Eggs -> real1', 'patch t1 real1 {"status":"purchased"}']);
    expect(outbox.resolveId(tmp)).toBe('real1');

    // A change made with the stale temp id after the add finished still goes to the real line.
    await outbox.enqueue({ type: 'delete', taskId: 't1', lineId: tmp });
    await outbox.flush(transport);
    expect(calls[2]).toBe('delete t1 real1');
  });

  it('folds edits into an add that has not been sent', async () => {
    const outbox = new Outbox(new MemoryStorage());
    const { transport, calls } = fakeTransport();
    await outbox.enqueue({ type: 'add', taskId: 't1', lineId: 'tmp_a', body: { description: 'Milk', quantity: 1 } });
    await outbox.enqueue({ type: 'patch', taskId: 't1', lineId: 'tmp_a', body: { quantity: 2, status: 'purchased' } });

    expect(outbox.ops).toHaveLength(1);
    await outbox.flush(transport);
    expect(calls).toEqual(['add t1 Milk -> real1']);
  });

  it('merges repeated edits to one item (tap, untap, tap) into one request', async () => {
    const outbox = new Outbox(new MemoryStorage());
    const { transport, calls } = fakeTransport();
    await outbox.enqueue({ type: 'patch', taskId: 't1', lineId: 'a', body: { status: 'purchased', purchasedAt: 'x' } });
    await outbox.enqueue({ type: 'patch', taskId: 't1', lineId: 'a', body: { status: 'needed' } });
    await outbox.enqueue({ type: 'patch', taskId: 't1', lineId: 'a', body: { status: 'purchased', actualUnitPrice: 2 } });

    await outbox.flush(transport);
    expect(calls).toEqual(['patch t1 a {"status":"purchased","purchasedAt":"x","actualUnitPrice":2}']);
  });

  it('forgets an item deleted before it ever reached the server', async () => {
    const outbox = new Outbox(new MemoryStorage());
    const { transport, calls } = fakeTransport();
    await outbox.enqueue({ type: 'add', taskId: 't1', lineId: 'tmp_a', body: { description: 'Milk' } });
    await outbox.enqueue({ type: 'patch', taskId: 't1', lineId: 'tmp_a', body: { status: 'purchased' } });
    await outbox.enqueue({ type: 'delete', taskId: 't1', lineId: 'tmp_a' });

    expect(outbox.ops).toHaveLength(0);
    await outbox.flush(transport);
    expect(calls).toEqual([]);
  });

  it('replaces unsent edits with the delete of an existing item', async () => {
    const outbox = new Outbox(new MemoryStorage());
    const { transport, calls } = fakeTransport();
    await outbox.enqueue({ type: 'patch', taskId: 't1', lineId: 'a', body: { status: 'purchased' } });
    await outbox.enqueue({ type: 'delete', taskId: 't1', lineId: 'a' });
    await outbox.flush(transport);
    expect(calls).toEqual(['delete t1 a']);
  });

  it('passes subtask paths through', async () => {
    const outbox = new Outbox(new MemoryStorage());
    const { transport, calls } = fakeTransport();
    await outbox.enqueue({ type: 'add', taskId: 't1', path: ['s1', 's2'], lineId: 'tmp_a', body: { description: 'Nails' } });
    await outbox.flush(transport);
    expect(calls).toEqual(['add t1 Nails @s1,s2 -> real1']);
  });

  it('shares one run between concurrent flushes', async () => {
    const outbox = new Outbox(new MemoryStorage());
    const { transport, calls } = fakeTransport();
    await outbox.enqueue({ type: 'delete', taskId: 't1', lineId: 'a' });
    const [r1, r2] = await Promise.all([outbox.flush(transport), outbox.flush(transport)]);
    expect(r1).toBe(r2);
    expect(calls).toEqual(['delete t1 a']);
  });

  it('starts empty when the saved queue is corrupt', async () => {
    const storage = new MemoryStorage();
    storage.data.set('qtask_shopping_outbox_v1', '{not json');
    const outbox = new Outbox(storage);
    await outbox.load();
    expect(outbox.ops).toHaveLength(0);
  });

  it('notifies subscribers with a fresh snapshot', async () => {
    const outbox = new Outbox(new MemoryStorage());
    const seen: number[] = [];
    outbox.subscribe(() => seen.push(outbox.getSnapshot().ops.length));
    await outbox.enqueue({ type: 'delete', taskId: 't1', lineId: 'a' });
    expect(seen).toContain(1);
  });
});

describe('helpers', () => {
  it('makes recognisable temp ids', () => {
    expect(isTempId(newTempId())).toBe(true);
    expect(isTempId('65a1b2c3d4e5f6a7b8c9d0e1')).toBe(false);
  });

  it('classifies errors', () => {
    expect(isRetryableError(new TypeError('Network request failed'))).toBe(true);
    expect(isRetryableError(new HttpError('x', 0))).toBe(true);
    expect(isRetryableError(new HttpError('x', 502))).toBe(true);
    expect(isRetryableError(new HttpError('x', 400))).toBe(false);
    expect(isRetryableError(new HttpError('x', 403))).toBe(false);
    expect(isRetryableError(new HttpError('x', 404))).toBe(false);
  });
});
