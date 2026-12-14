/**
 * Stand-ins for what only a phone has: the native KDB module, the Keychain and the file system,
 * in memory. Used by jest.mock factories, so it must not import the app's own modules.
 */

export function fakeNative() {
  const data = new Map<string, Map<string, string>>();
  const coll = (name: string) => {
    let c = data.get(name);
    if (!c) data.set(name, (c = new Map()));
    return c;
  };
  return {
    nativeAvailable: true,
    deviceName: () => 'Test iPhone',
    bleBridge: { send() {}, onMessage: () => () => {}, reset() {} },
    data,
    kdb: {
      open: async () => 'ok',
      scan: async (name: string) => [...coll(name).values()].map((s) => JSON.parse(s)),
      get: async (name: string, key: string) => {
        const s = coll(name).get(key);
        return s ? JSON.parse(s) : null;
      },
      put: async (name: string, key: string, doc: unknown) => void coll(name).set(key, JSON.stringify(doc)),
      delete: async (name: string, key: string) => void coll(name).delete(key),
      apply: async (ops: Array<{ op: string; c: string; k: string; doc?: unknown }>) => {
        for (const op of ops) {
          if (op.op === 'put') coll(op.c).set(op.k, JSON.stringify(op.doc));
          else coll(op.c).delete(op.k);
        }
      },
      close: async () => {},
    },
  };
}

export function fakeSecureStore() {
  const items = new Map<string, string>();
  return {
    AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 1,
    getItemAsync: async (k: string) => items.get(k) ?? null,
    setItemAsync: async (k: string, v: string) => void items.set(k, v),
    deleteItemAsync: async (k: string) => void items.delete(k),
  };
}

/** The part of expo-file-system's File/Directory that photoStorage.ts and localPhotos.ts use. */
export function fakeFileSystem() {
  const files = new Map<string, Uint8Array>();
  const dirs = new Set<string>(['file:///documents']);
  const join = (parts: Array<string | { uri: string }>) => parts.map((p) => (typeof p === 'string' ? p : p.uri)).join('/');
  class File {
    uri: string;
    constructor(...parts: Array<string | { uri: string }>) {
      this.uri = join(parts);
    }
    get name() {
      return this.uri.slice(this.uri.lastIndexOf('/') + 1);
    }
    get exists() {
      return files.has(this.uri);
    }
    create() {
      if (this.exists) throw new Error('already exists');
      files.set(this.uri, new Uint8Array());
    }
    write(bytes: Uint8Array) {
      files.set(this.uri, new Uint8Array(bytes));
    }
    async bytes() {
      const b = files.get(this.uri);
      if (!b) throw new Error('no such file');
      return new Uint8Array(b);
    }
    async text() {
      return new TextDecoder().decode(await this.bytes());
    }
    delete() {
      if (!files.delete(this.uri)) throw new Error('no such file');
    }
    moveSync(target: { uri: string }) {
      if (files.has(target.uri)) throw new Error('destination exists');
      files.set(target.uri, files.get(this.uri)!);
      files.delete(this.uri);
      this.uri = target.uri;
    }
  }
  class Directory {
    uri: string;
    constructor(...parts: Array<string | { uri: string }>) {
      this.uri = join(parts);
    }
    get exists() {
      return dirs.has(this.uri);
    }
    create() {
      dirs.add(this.uri);
    }
    list() {
      return [...files.keys()].filter((u) => u.startsWith(`${this.uri}/`)).map((u) => new File(u));
    }
  }
  return { File, Directory, Paths: { document: { uri: 'file:///documents' } }, files };
}
