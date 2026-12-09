/**
 * The photo upload outbox (docs/Shopping_Plan.md §4, "Photo bytes and sync"): a photo taken in a
 * store with no signal is kept on the device and uploaded when the network comes back, including
 * after the app was closed. Entries are persisted (outboxStore.ts) together with their image files.
 *
 * This file is the logic only — no Expo or React Native import — so it is unit-tested with fake
 * storage and a fake uploader.
 */

import type { Attachment, PhotoRole } from '@qtask/shared';

export interface OutboxEntry {
  id: string;
  taskId: string;
  role: PhotoRole;
  subtaskPath: string[];
  materialLineId?: string;
  caption?: string;
  /** Local file URIs, owned by the outbox until the upload lands. */
  photoUri: string;
  thumbUri: string;
  width: number;
  height: number;
  takenAt?: string;
  createdAt: number;
  attempts: number;
  /** Not before this time (ms epoch). */
  nextAttemptAt: number;
  lastError?: string;
  /** The server refused it for good (permissions, bad image); kept so the user sees why. */
  failed?: boolean;
}

export type NewOutboxEntry = Omit<OutboxEntry, 'id' | 'createdAt' | 'attempts' | 'nextAttemptAt'>;

export interface OutboxDeps {
  load(): Promise<OutboxEntry[]>;
  save(entries: OutboxEntry[]): Promise<void>;
  upload(entry: OutboxEntry): Promise<Attachment>;
  /** Deletes the entry's local image files. */
  discardFiles(entry: OutboxEntry): Promise<void>;
  now(): number;
  newId(): string;
}

/** An error with an HTTP status, as ApiError carries; status 0 = no response. */
export function isPermanentFailure(error: unknown): boolean {
  const status = (error as { status?: unknown })?.status;
  if (typeof status !== 'number' || status === 0) return false; // offline, DNS, timeout
  if (status === 401 || status === 408 || status === 429) return false; // log in again / slow down
  return status >= 400 && status < 500;
}

function isNoResponse(error: unknown): boolean {
  const status = (error as { status?: unknown })?.status;
  return typeof status !== 'number' || status === 0;
}

const BASE_DELAY_MS = 15_000;
const MAX_DELAY_MS = 10 * 60_000;

export function retryDelay(attempts: number): number {
  return Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** Math.max(0, attempts - 1));
}

type Listener = () => void;
type UploadedListener = (entry: OutboxEntry, attachment: Attachment) => void;

export class PhotoOutbox {
  private list: OutboxEntry[] = [];
  private loaded: Promise<void> | null = null;
  private flushing: Promise<FlushResult> | null = null;
  private listeners = new Set<Listener>();
  private uploadedListeners = new Set<UploadedListener>();

  constructor(private readonly deps: OutboxDeps) {}

  init(): Promise<void> {
    if (!this.loaded) {
      this.loaded = this.deps
        .load()
        .then((entries) => {
          this.list = entries;
          this.emit();
        })
        .catch(() => {
          this.list = [];
        });
    }
    return this.loaded;
  }

  /** A snapshot; a new array whenever something changed (for useSyncExternalStore). */
  entries(): OutboxEntry[] {
    return this.list;
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onUploaded(listener: UploadedListener): () => void {
    this.uploadedListeners.add(listener);
    return () => this.uploadedListeners.delete(listener);
  }

  async add(input: NewOutboxEntry): Promise<OutboxEntry> {
    await this.init();
    const entry: OutboxEntry = {
      ...input,
      id: this.deps.newId(),
      createdAt: this.deps.now(),
      attempts: 0,
      nextAttemptAt: 0,
    };
    await this.replace([...this.list, entry]);
    return entry;
  }

  /** Drops an entry and its files (the user gave up on it). */
  async discard(id: string): Promise<void> {
    await this.init();
    const entry = this.list.find((e) => e.id === id);
    if (!entry) return;
    await this.replace(this.list.filter((e) => e.id !== id));
    await this.deps.discardFiles(entry).catch(() => undefined);
  }

  /** Makes a waiting or failed entry eligible right away. */
  async retry(id: string): Promise<void> {
    await this.init();
    await this.replace(this.list.map((e) => (e.id === id ? { ...e, failed: false, nextAttemptAt: 0 } : e)));
  }

  /** Uploads every entry that is due, one at a time, oldest first. Concurrent calls share one run. */
  flush(options: { force?: boolean } = {}): Promise<FlushResult> {
    if (!this.flushing) {
      this.flushing = this.run(options.force ?? false).finally(() => {
        this.flushing = null;
      });
    }
    return this.flushing;
  }

  private async run(force: boolean): Promise<FlushResult> {
    await this.init();
    const result: FlushResult = { uploaded: 0, failed: 0, waiting: 0 };
    const due = [...this.list].sort((a, b) => a.createdAt - b.createdAt);
    for (const candidate of due) {
      const entry = this.list.find((e) => e.id === candidate.id);
      if (!entry || entry.failed) continue;
      if (!force && entry.nextAttemptAt > this.deps.now()) {
        result.waiting++;
        continue;
      }
      try {
        const attachment = await this.deps.upload(entry);
        await this.replace(this.list.filter((e) => e.id !== entry.id));
        await this.deps.discardFiles(entry).catch(() => undefined);
        result.uploaded++;
        for (const listener of this.uploadedListeners) listener(entry, attachment);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const attempts = entry.attempts + 1;
        if (isPermanentFailure(error)) {
          result.failed++;
          await this.update(entry.id, { attempts, failed: true, lastError: message });
        } else {
          result.waiting++;
          await this.update(entry.id, { attempts, lastError: message, nextAttemptAt: this.deps.now() + retryDelay(attempts) });
          // No response at all (no signal): the rest would fail the same way.
          if (isNoResponse(error)) break;
        }
      }
    }
    return result;
  }

  private async update(id: string, patch: Partial<OutboxEntry>): Promise<void> {
    await this.replace(this.list.map((e) => (e.id === id ? { ...e, ...patch } : e)));
  }

  private async replace(next: OutboxEntry[]): Promise<void> {
    this.list = next;
    this.emit();
    await this.deps.save(next);
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }
}

export interface FlushResult {
  uploaded: number;
  failed: number;
  waiting: number;
}
