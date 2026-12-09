/**
 * A small persisted queue of shopping-item changes (docs/Shopping_Plan.md §5.2: "it must
 * work with flaky signal"). Every check-off, quick-add, edit or delete made in shopping mode
 * is written here first and then replayed, strictly in order, against the per-item material
 * endpoints. The queue is saved after every change, so it survives losing signal and an app
 * restart; the screen shows server data with the queued changes laid over it.
 *
 * Kept free of React and React Native so it can be unit-tested: storage and transport are
 * passed in.
 *
 * - Items added while offline get a temporary id (`tmp_…`). When the add reaches the server,
 *   the real id is recorded and every later op on that item is rewritten to use it.
 * - Ops that have not been sent yet are coalesced: edits to an item still waiting to be added
 *   fold into the add, repeated edits to one item fold together, and deleting an item that
 *   never reached the server drops its ops altogether.
 * - Network errors, 401, 408, 429 and 5xx stop the replay and keep the op for the next try.
 *   Any other 4xx (validation, permission, the item or task is gone) drops the op and
 *   records a failure for the UI, so one bad change cannot block the queue forever.
 */

import type { MaterialChangeResult, MaterialLineCreate, MaterialLinePatch } from '@qtask/shared';

export type OutboxOpInput =
  | { type: 'add'; taskId: string; path?: string[]; lineId: string; body: MaterialLineCreate }
  | { type: 'patch'; taskId: string; path?: string[]; lineId: string; body: MaterialLinePatch }
  | { type: 'delete'; taskId: string; path?: string[]; lineId: string };

export type OutboxOp = OutboxOpInput & { id: string; createdAt: string; attempts: number };

export interface OutboxFailure {
  op: OutboxOp;
  message: string;
  status?: number;
  at: string;
}

export interface OutboxStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
}

export interface OutboxTransport {
  add(taskId: string, body: MaterialLineCreate, path?: string[]): Promise<MaterialChangeResult>;
  patch(taskId: string, lineId: string, body: MaterialLinePatch, path?: string[]): Promise<MaterialChangeResult>;
  remove(taskId: string, lineId: string, path?: string[]): Promise<MaterialChangeResult>;
}

export interface FlushResult {
  /** Ops that reached the server. */
  sent: number;
  /** Ops dropped after a permanent error. */
  dropped: number;
  /** True when replay stopped on a temporary error and ops remain. */
  blocked: boolean;
  remaining: number;
}

interface PersistedState {
  version: 1;
  ops: OutboxOp[];
  idMap: Record<string, string>;
  failures: OutboxFailure[];
}

const TEMP_PREFIX = 'tmp_';
const MAX_ID_MAP = 200;
const MAX_FAILURES = 20;

export function isTempId(id: string): boolean {
  return id.startsWith(TEMP_PREFIX);
}

export function newTempId(): string {
  return `${TEMP_PREFIX}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

/** Whether an error from the transport is worth retrying later (vs. dropping the op). */
export function isRetryableError(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status;
  if (typeof status !== 'number' || status === 0) return true; // network failure, no server configured
  if (status === 401 || status === 408 || status === 429) return true;
  return status >= 500;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class Outbox {
  private state: PersistedState = { version: 1, ops: [], idMap: {}, failures: [] };
  private listeners = new Set<() => void>();
  private inFlightId: string | null = null;
  private flushing: Promise<FlushResult> | null = null;
  private saving: Promise<void> = Promise.resolve();
  private loading: Promise<void> | null = null;
  private seq = 0;
  /** Immutable snapshot for useSyncExternalStore. */
  private snapshot: { ops: readonly OutboxOp[]; failures: readonly OutboxFailure[]; inFlightId: string | null } = {
    ops: [],
    failures: [],
    inFlightId: null,
  };

  constructor(
    private readonly storage: OutboxStorage,
    private readonly key = 'qtask_shopping_outbox_v1'
  ) {}

  /**
   * Restores the queue saved by a previous run. Every method that changes the queue waits
   * for this first, so nothing enqueued early can overwrite the saved queue.
   */
  load(): Promise<void> {
    if (!this.loading) this.loading = this.restore();
    return this.loading;
  }

  private async restore(): Promise<void> {
    try {
      const raw = await this.storage.getItem(this.key);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<PersistedState>;
        if (parsed && parsed.version === 1 && Array.isArray(parsed.ops)) {
          this.state = {
            version: 1,
            ops: parsed.ops,
            idMap: parsed.idMap ?? {},
            failures: (parsed.failures ?? []).slice(-MAX_FAILURES),
          };
        }
      }
    } catch {
      // A corrupt or unreadable queue must not stop the app; start empty.
    }
    this.changed(false);
  }

  getSnapshot = () => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  get ops(): readonly OutboxOp[] {
    return this.state.ops;
  }

  get failures(): readonly OutboxFailure[] {
    return this.state.failures;
  }

  /** The id the server knows for a line (a temp id once its add has gone through). */
  resolveId(lineId: string): string {
    return this.state.idMap[lineId] ?? lineId;
  }

  /** Waits until the queue is on disk. */
  async saved(): Promise<void> {
    await this.saving;
  }

  async clearFailures(): Promise<void> {
    await this.load();
    if (this.state.failures.length === 0) return;
    this.state.failures = [];
    this.changed();
    await this.saved();
  }

  /** Adds a change to the queue (folding it into unsent ops where possible) and saves it. */
  async enqueue(input: OutboxOpInput): Promise<void> {
    await this.load();
    const lineId = this.resolveId(input.lineId);
    const op = { ...input, lineId } as OutboxOpInput;
    const ops = this.state.ops;
    const sameLine = (o: OutboxOp) => o.taskId === op.taskId && o.lineId === lineId && o.id !== this.inFlightId;

    if (op.type === 'patch') {
      const last = [...ops].reverse().find((o) => o.taskId === op.taskId && o.lineId === lineId);
      if (last && last.id !== this.inFlightId && (last.type === 'add' || last.type === 'patch')) {
        last.body = { ...last.body, ...op.body } as typeof last.body;
        this.changed();
        return this.saved();
      }
    } else if (op.type === 'delete') {
      const pendingAdd = ops.find((o) => o.type === 'add' && sameLine(o));
      if (pendingAdd) {
        // Never reached the server: forget it entirely.
        this.state.ops = ops.filter((o) => !sameLine(o));
        this.changed();
        return this.saved();
      }
      this.state.ops = ops.filter((o) => !(o.type === 'patch' && sameLine(o)));
    }

    this.state.ops.push({
      ...op,
      id: `${Date.now().toString(36)}-${(this.seq++).toString(36)}`,
      createdAt: new Date().toISOString(),
      attempts: 0,
    } as OutboxOp);
    this.changed();
    return this.saved();
  }

  /**
   * Replays queued ops in order until the queue is empty or a temporary error stops it.
   * Concurrent calls share one run. `onApplied` gets each server response (to refresh the
   * cached task).
   */
  flush(transport: OutboxTransport, onApplied?: (op: OutboxOp, result: MaterialChangeResult) => void): Promise<FlushResult> {
    if (!this.flushing) {
      this.flushing = this.run(transport, onApplied).finally(() => {
        this.flushing = null;
      });
    }
    return this.flushing;
  }

  private async run(
    transport: OutboxTransport,
    onApplied?: (op: OutboxOp, result: MaterialChangeResult) => void
  ): Promise<FlushResult> {
    await this.load();
    let sent = 0;
    let dropped = 0;
    for (;;) {
      const op = this.state.ops[0];
      if (!op) break;
      this.inFlightId = op.id;
      this.changed(false);
      try {
        const result = await send(transport, op);
        sent += 1;
        this.state.ops.shift();
        if (op.type === 'add') this.mapId(op.lineId, result.lineId);
        this.inFlightId = null;
        this.changed();
        onApplied?.(op, result);
      } catch (error) {
        this.inFlightId = null;
        if (isRetryableError(error)) {
          op.attempts += 1;
          this.changed();
          await this.saved();
          return { sent, dropped, blocked: true, remaining: this.state.ops.length };
        }
        this.state.ops.shift();
        dropped += 1;
        if (op.type === 'add') {
          // Later ops on an item that was never created would only fail too.
          const orphaned = this.state.ops.filter((o) => o.taskId === op.taskId && o.lineId === op.lineId);
          dropped += orphaned.length;
          this.state.ops = this.state.ops.filter((o) => !orphaned.includes(o));
        }
        const status = (error as { status?: unknown }).status;
        this.state.failures = [
          ...this.state.failures,
          { op, message: errorMessage(error), status: typeof status === 'number' ? status : undefined, at: new Date().toISOString() },
        ].slice(-MAX_FAILURES);
        this.changed();
      }
    }
    await this.saved();
    return { sent, dropped, blocked: false, remaining: 0 };
  }

  private mapId(tempId: string, realId: string) {
    this.state.idMap[tempId] = realId;
    const keys = Object.keys(this.state.idMap);
    if (keys.length > MAX_ID_MAP) {
      for (const k of keys.slice(0, keys.length - MAX_ID_MAP)) delete this.state.idMap[k];
    }
    for (const o of this.state.ops) {
      if (o.lineId === tempId) o.lineId = realId;
    }
  }

  private changed(persist = true) {
    this.snapshot = {
      ops: this.state.ops.map((o) => ({ ...o })),
      failures: [...this.state.failures],
      inFlightId: this.inFlightId,
    };
    if (persist) {
      const data = JSON.stringify(this.state);
      this.saving = this.saving
        .then(() => this.storage.setItem(this.key, data))
        .catch(() => {
          // Keep going in memory; the next change tries to save again.
        });
    }
    for (const listener of this.listeners) listener();
  }
}

function send(transport: OutboxTransport, op: OutboxOp): Promise<MaterialChangeResult> {
  switch (op.type) {
    case 'add':
      return transport.add(op.taskId, op.body, op.path);
    case 'patch':
      return transport.patch(op.taskId, op.lineId, op.body, op.path);
    case 'delete':
      return transport.remove(op.taskId, op.lineId, op.path);
  }
}
