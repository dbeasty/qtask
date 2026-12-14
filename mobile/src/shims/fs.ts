/**
 * `node:fs` and `node:fs/promises` for Hermes: a tiny virtual file system of UTF-8 text
 * files. Paths are opaque keys (normalised: duplicate and trailing slashes removed).
 *
 * Storage is pluggable through `setFsBackend` (e.g. expo-file-system, MMKV, SecureStore);
 * the default backend is an in-memory Map, i.e. nothing survives an app restart.
 *
 * Every file read or written goes through an in-memory cache, which is what the
 * synchronous APIs (`existsSync`, `readFileSync`, `writeFileSync`) see. LIMIT: a sync call
 * only sees files that this process already read or wrote, or that were loaded with
 * `preloadFs([...paths])` (or the `preload` option of `setFsBackend`). A file that exists
 * only in the backend looks missing to `existsSync`/`readFileSync` until preloaded.
 * `writeFileSync` updates the cache at once and writes the backend in the background
 * (failures are reported through `onBackgroundError`).
 *
 * Content is text: binary data passed to writeFile is stored as its UTF-8 decoding.
 * Directories are implicit: `mkdir` records the name (so `existsSync(dir)` is true and
 * `open(dir, 'r')` works), and any file path implies its parents.
 * Permissions (`mode`, `chmod`) are accepted and ignored; `fsync` is a no-op.
 */

import { Buffer } from './buffer';

export interface FsBackend {
  read(path: string): Promise<string | null>;
  write(path: string, data: string): Promise<void>;
  remove(path: string): Promise<void>;
}

class MemoryBackend implements FsBackend {
  readonly files = new Map<string, string>();
  async read(p: string) {
    return this.files.has(p) ? this.files.get(p)! : null;
  }
  async write(p: string, d: string) {
    this.files.set(p, d);
  }
  async remove(p: string) {
    this.files.delete(p);
  }
}

let backend: FsBackend = new MemoryBackend();
/** path -> content, or null = known not to exist in the backend. */
const cache = new Map<string, string | null>();
const dirs = new Set<string>(['/', '.']);
let onBackgroundError: (e: unknown) => void = () => undefined;

export interface SetFsBackendOptions {
  /** Paths to read from the backend into the cache (asynchronously; await the result). */
  preload?: string[];
  /** Called when a background write from writeFileSync fails. */
  onBackgroundError?: (e: unknown) => void;
}

/**
 * Swaps the storage. The second argument is either options, or the backend's current
 * contents as `[path, data]` pairs (e.g. from one scan of the database), which seed the
 * cache synchronously so the sync APIs see every file at once.
 */
export function setFsBackend(b: FsBackend, opts: SetFsBackendOptions | Array<[string, string]> = {}): Promise<void> {
  backend = b;
  cache.clear();
  dirs.clear();
  dirs.add('/');
  dirs.add('.');
  if (Array.isArray(opts)) {
    for (const [p, d] of opts) cache.set(norm(p), d);
    return Promise.resolve();
  }
  if (opts.onBackgroundError) onBackgroundError = opts.onBackgroundError;
  return preloadFs(opts.preload ?? []);
}

/** Back to a fresh in-memory backend (tests). */
export function resetFs(): void {
  void setFsBackend(new MemoryBackend());
}

/** Reads these paths from the backend into the cache so the sync APIs can see them. */
export async function preloadFs(paths: string[]): Promise<void> {
  for (const p of paths) {
    const k = norm(p);
    cache.set(k, await backend.read(k));
  }
}

function norm(p: string | URL | Uint8Array): string {
  let s = typeof p === 'string' ? p : p instanceof URL ? p.pathname : Buffer.from(p).toString('utf8');
  s = s.replace(/\/+/g, '/');
  if (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  return s;
}

function parentOf(p: string): string {
  const i = p.lastIndexOf('/');
  return i <= 0 ? (i === 0 ? '/' : '.') : p.slice(0, i);
}

function fsError(code: 'ENOENT' | 'EISDIR' | 'EBADF', syscall: string, path: string): Error {
  const errno = { ENOENT: -2, EISDIR: -21, EBADF: -9 }[code];
  const text = { ENOENT: 'no such file or directory', EISDIR: 'illegal operation on a directory', EBADF: 'bad file descriptor' }[code];
  const e = new Error(`${code}: ${text}, ${syscall} '${path}'`) as Error & { code: string; errno: number; syscall: string; path: string };
  e.code = code;
  e.errno = errno;
  e.syscall = syscall;
  e.path = path;
  return e;
}

function isDir(k: string): boolean {
  if (dirs.has(k)) return true;
  const prefix = k === '/' ? '/' : `${k}/`;
  for (const [p, v] of cache) if (v !== null && p.startsWith(prefix)) return true;
  return false;
}

function text(data: string | Uint8Array, enc?: string): string {
  if (typeof data === 'string') return enc && enc !== 'utf8' && enc !== 'utf-8' ? Buffer.from(data, enc as BufferEncoding).toString('utf8') : data;
  return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
}

type EncOpt = string | { encoding?: string | null; flag?: string; mode?: number } | null | undefined;
const encOf = (o: EncOpt): string | null => (typeof o === 'string' ? o : (o?.encoding ?? null));

function present(content: string, enc: string | null): string | Buffer {
  if (!enc) return Buffer.from(content, 'utf8');
  if (enc === 'utf8' || enc === 'utf-8') return content;
  return Buffer.from(content, 'utf8').toString(enc as BufferEncoding);
}

async function load(k: string): Promise<string | null> {
  if (cache.has(k)) return cache.get(k)!;
  const v = await backend.read(k);
  cache.set(k, v);
  return v;
}

async function store(k: string, content: string): Promise<void> {
  if (isDir(k) && dirs.has(k)) throw fsError('EISDIR', 'open', k);
  cache.set(k, content);
  await backend.write(k, content);
}

// --- promises API ---------------------------------------------------------------------------

export async function readFile(path: string, options?: EncOpt): Promise<string | Buffer> {
  const k = norm(path);
  if (dirs.has(k)) throw fsError('EISDIR', 'read', k);
  const v = await load(k);
  if (v === null) throw fsError('ENOENT', 'open', k);
  return present(v, encOf(options));
}

export async function writeFile(path: string, data: string | Uint8Array, options?: EncOpt): Promise<void> {
  const k = norm(path);
  const flag = typeof options === 'object' && options ? options.flag : undefined;
  if (flag === 'a') {
    const prev = (await load(k)) ?? '';
    return store(k, prev + text(data, encOf(options) ?? undefined));
  }
  return store(k, text(data, encOf(options) ?? undefined));
}

export async function appendFile(path: string, data: string | Uint8Array): Promise<void> {
  return writeFile(path, data, { flag: 'a' });
}

export async function mkdir(path: string, _options?: { recursive?: boolean; mode?: number } | number): Promise<string | undefined> {
  let k = norm(path);
  const created = dirs.has(k) ? undefined : k;
  while (k && !dirs.has(k)) {
    dirs.add(k);
    k = parentOf(k);
  }
  return created;
}

export async function rename(from: string, to: string): Promise<void> {
  const a = norm(from);
  const b = norm(to);
  const v = await load(a);
  if (v === null) throw fsError('ENOENT', 'rename', a);
  if (a === b) return;
  await store(b, v);
  cache.set(a, null);
  await backend.remove(a);
}

export async function chmod(_path: string, _mode: number): Promise<void> {
  /* permissions are not modelled */
}

export async function unlink(path: string): Promise<void> {
  const k = norm(path);
  const v = await load(k);
  if (v === null) throw fsError('ENOENT', 'unlink', k);
  cache.set(k, null);
  await backend.remove(k);
}

export async function rm(path: string, options: { force?: boolean; recursive?: boolean } = {}): Promise<void> {
  const k = norm(path);
  if (isDir(k)) {
    if (!options.recursive) throw fsError('EISDIR', 'rm', k);
    const prefix = `${k}/`;
    for (const [p, v] of [...cache]) {
      if (v !== null && p.startsWith(prefix)) {
        cache.set(p, null);
        await backend.remove(p);
      }
    }
    for (const d of [...dirs]) if (d === k || d.startsWith(prefix)) dirs.delete(d);
    return;
  }
  const v = await load(k);
  if (v === null) {
    if (options.force) return;
    throw fsError('ENOENT', 'rm', k);
  }
  cache.set(k, null);
  await backend.remove(k);
}

export async function access(path: string): Promise<void> {
  const k = norm(path);
  if (isDir(k)) return;
  if ((await load(k)) === null) throw fsError('ENOENT', 'access', k);
}

export async function stat(path: string): Promise<{ isFile(): boolean; isDirectory(): boolean; size: number; mtimeMs: number }> {
  const k = norm(path);
  if (isDir(k)) return { isFile: () => false, isDirectory: () => true, size: 0, mtimeMs: 0 };
  const v = await load(k);
  if (v === null) throw fsError('ENOENT', 'stat', k);
  return { isFile: () => true, isDirectory: () => false, size: Buffer.byteLength(v, 'utf8'), mtimeMs: 0 };
}

export interface FileHandle {
  readonly fd: number;
  writeFile(data: string | Uint8Array, options?: EncOpt): Promise<void>;
  readFile(options?: EncOpt): Promise<string | Buffer>;
  sync(): Promise<void>;
  datasync(): Promise<void>;
  close(): Promise<void>;
}

let nextFd = 3;

/**
 * `open(path, flags, mode)`. 'w' truncates (creates the file empty), 'a' appends, 'r' reads.
 * Opening a directory with 'r' returns a handle whose `sync()` is a no-op (the durable-rename
 * idiom in meta.ts / local/files.ts).
 */
export async function open(path: string, flags: string | number = 'r', _mode?: number): Promise<FileHandle> {
  const k = norm(path);
  const f = typeof flags === 'number' ? 'r' : flags;
  const dir = isDir(k);
  if (f.startsWith('r') && !dir && (await load(k)) === null) throw fsError('ENOENT', 'open', k);
  if (dir && !f.startsWith('r')) throw fsError('EISDIR', 'open', k);
  if (f.startsWith('w')) await store(k, '');
  else if (f.startsWith('a') && (await load(k)) === null) await store(k, '');
  let closed = false;
  const check = () => {
    if (closed) throw fsError('EBADF', 'write', k);
  };
  return {
    fd: nextFd++,
    async writeFile(data, options) {
      check();
      if (dir) throw fsError('EISDIR', 'write', k);
      const t = text(data, encOf(options) ?? undefined);
      // Node's FileHandle.writeFile writes from the current position: after 'w' that is the start.
      await store(k, f.startsWith('a') ? ((await load(k)) ?? '') + t : t);
    },
    async readFile(options) {
      check();
      if (dir) throw fsError('EISDIR', 'read', k);
      return readFile(k, options);
    },
    async sync() {
      check();
    },
    async datasync() {
      check();
    },
    async close() {
      closed = true;
    },
  };
}

export const promises = { readFile, writeFile, appendFile, mkdir, rename, chmod, unlink, rm, access, stat, open };

// --- sync API (cache only; see the header) ---------------------------------------------------

export function existsSync(path: string): boolean {
  const k = norm(path);
  return isDir(k) || (cache.get(k) ?? null) !== null;
}

export function readFileSync(path: string, options?: EncOpt): string | Buffer {
  const k = norm(path);
  const v = cache.get(k) ?? null;
  if (v === null) throw fsError('ENOENT', 'open', k);
  return present(v, encOf(options));
}

export function writeFileSync(path: string, data: string | Uint8Array, options?: EncOpt): void {
  const k = norm(path);
  const t = text(data, encOf(options) ?? undefined);
  cache.set(k, t);
  backend.write(k, t).catch(onBackgroundError);
}

export function mkdirSync(path: string, options?: { recursive?: boolean; mode?: number }): void {
  void mkdir(path, options);
}

export const constants = { F_OK: 0, R_OK: 4, W_OK: 2, X_OK: 1 };

export default { promises, existsSync, readFileSync, writeFileSync, mkdirSync, constants, setFsBackend, preloadFs, resetFs };
