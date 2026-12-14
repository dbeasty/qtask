/**
 * `node:crypto` for Hermes: exactly the subset the shared sync code (src/sync/**) uses,
 * built on @noble/{curves,hashes,ciphers}. Anything outside that subset throws a clear
 * "not supported" error instead of misbehaving.
 *
 * Supported:
 *   createHash('sha256' | 'sha1' | 'sha512' | 'sha384'), createHmac(same)
 *   randomBytes, timingSafeEqual
 *   hkdfSync(digest, ikm, salt, info, len)                -> ArrayBuffer (like Node)
 *   createCipheriv / createDecipheriv('chacha20-poly1305', key, 12-byte nonce, {authTagLength: 16})
 *   generateKeyPairSync('ed25519' | 'x25519')
 *   createPublicKey / createPrivateKey (KeyObject, PEM, {key, format:'der'|'pem', type:'spki'|'pkcs8'})
 *   KeyObject.export({type:'spki'|'pkcs8', format:'der'|'pem'})  byte-identical to Node
 *   sign(null, data, ed25519Key) / verify(null, data, key, sig)
 *   diffieHellman({privateKey, publicKey}) for X25519
 *
 * Not supported (throws): EC / RSA keys (x509.ts `createSelfSignedCert`), sign/verify with
 * a digest algorithm, other ciphers.
 *
 * Difference from Node, by design: the AEAD Decipher authenticates before releasing any
 * plaintext, so `update()` returns an empty Buffer and `final()` returns everything.
 * Callers that do `Buffer.concat([d.update(x), d.final()])` (all of ours) see no difference.
 */

import { Buffer } from './buffer';
import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import { sha1 } from '@noble/hashes/legacy.js';
import { sha256, sha384, sha512 } from '@noble/hashes/sha2.js';
import { hmac } from '@noble/hashes/hmac.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { chacha20poly1305 } from '@noble/ciphers/chacha.js';

type BinaryLike = string | Uint8Array | ArrayBuffer | DataView;
type Encoding = 'utf8' | 'utf-8' | 'hex' | 'base64' | 'base64url' | 'latin1' | 'binary' | 'ascii';

function notSupported(what: string): never {
  const e = new Error(`node:crypto shim: ${what} is not supported on this platform`) as Error & { code: string };
  e.code = 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM';
  throw e;
}

/** A plain Uint8Array of THIS realm over the same bytes (noble checks `instanceof Uint8Array`). */
function u8(data: BinaryLike, enc?: Encoding): Uint8Array {
  if (typeof data === 'string') {
    const b = Buffer.from(data, (enc ?? 'utf8') as BufferEncoding);
    return new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
  }
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  // Cross-realm ArrayBuffer (jest vm contexts)
  if (data && Object.prototype.toString.call(data) === '[object ArrayBuffer]') return new Uint8Array(data as ArrayBuffer);
  throw new TypeError('The "data" argument must be of type string or an instance of Buffer, TypedArray, or DataView.');
}

function toBuf(bytes: Uint8Array): Buffer {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function out(bytes: Uint8Array, enc?: string): Buffer | string {
  const b = toBuf(bytes);
  return enc ? b.toString(enc as BufferEncoding) : b;
}

// --- randomness ---------------------------------------------------------------------------------

type RandomSource = (n: number) => Uint8Array;
let randomSource: RandomSource | null = null;

function pickRandomSource(): RandomSource {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const expo = require('expo-crypto') as { getRandomBytes?: (n: number) => Uint8Array };
    if (typeof expo.getRandomBytes === 'function') {
      const probe = expo.getRandomBytes(16);
      if (probe && probe.length === 16 && probe.some((b) => b !== 0)) {
        // expo-crypto refuses more than 1024 bytes per call.
        return (n) => {
          if (n <= 1024) return expo.getRandomBytes!(n);
          const a = new Uint8Array(n);
          for (let o = 0; o < n; o += 1024) a.set(expo.getRandomBytes!(Math.min(1024, n - o)), o);
          return a;
        };
      }
    }
  } catch {
    /* no native module (jest) */
  }
  const c = (globalThis as { crypto?: { getRandomValues?: (a: Uint8Array) => Uint8Array } }).crypto;
  if (c?.getRandomValues) {
    return (n) => {
      const a = new Uint8Array(n);
      for (let o = 0; o < n; o += 65536) c.getRandomValues!(a.subarray(o, Math.min(n, o + 65536)));
      return a;
    };
  }
  throw new Error('node:crypto shim: no secure random source (expo-crypto or crypto.getRandomValues)');
}

/** Raw secure random bytes (not a Buffer). Exported for install.ts. */
export function secureRandom(n: number): Uint8Array {
  if (!randomSource) randomSource = pickRandomSource();
  if (n === 0) return new Uint8Array(0);
  const r = randomSource(n);
  if (!r || r.length !== n) throw new Error('node:crypto shim: random source returned the wrong length');
  return u8(r);
}

export function randomBytes(size: number): Buffer;
export function randomBytes(size: number, cb: (err: Error | null, buf: Buffer) => void): void;
export function randomBytes(size: number, cb?: (err: Error | null, buf: Buffer) => void): Buffer | void {
  if (!Number.isInteger(size) || size < 0 || size > 2 ** 31 - 1) throw new RangeError(`The value of "size" is out of range. Received ${size}`);
  const b = toBuf(secureRandom(size));
  if (!cb) return b;
  queueMicrotask(() => cb(null, b));
}

export function randomInt(min: number, max?: number): number {
  if (max === undefined) {
    max = min;
    min = 0;
  }
  const range = max - min;
  if (!(range > 0) || range > 2 ** 48) throw new RangeError('randomInt range');
  const limit = Math.floor(2 ** 48 / range) * range;
  for (;;) {
    const v = toBuf(secureRandom(6)).readUIntBE(0, 6);
    if (v < limit) return min + (v % range);
  }
}

export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  const x = u8(a);
  const y = u8(b);
  if (x.length !== y.length) {
    const e = new RangeError('Input buffers must have the same byte length') as RangeError & { code: string };
    e.code = 'ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH';
    throw e;
  }
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x[i]! ^ y[i]!;
  return d === 0;
}

// --- hashes / hmac / hkdf -----------------------------------------------------------------------

const HASHES = { sha256, sha1, sha512, sha384 } as const;
type HashName = keyof typeof HASHES;

function hashFn(name: string) {
  const n = name.toLowerCase().replace('-', '') as HashName;
  const h = HASHES[n];
  if (!h) notSupported(`digest "${name}"`);
  return h;
}

interface Updatable {
  update(data: Uint8Array): unknown;
  digest(): Uint8Array;
  clone?(): Updatable;
}

export class Hash {
  private done = false;
  constructor(private readonly h: Updatable) {}
  update(data: BinaryLike, enc?: Encoding): this {
    if (this.done) throw new Error('Digest already called');
    this.h.update(u8(data, enc));
    return this;
  }
  digest(): Buffer;
  digest(enc: Encoding): string;
  digest(enc?: Encoding): Buffer | string {
    if (this.done) throw new Error('Digest already called');
    this.done = true;
    return out(this.h.digest(), enc);
  }
  copy(): Hash {
    if (!this.h.clone) notSupported('Hash.copy');
    return new Hash(this.h.clone());
  }
}
export type Hmac = Hash;

export function createHash(algorithm: string): Hash {
  return new Hash(hashFn(algorithm).create() as unknown as Updatable);
}

export function createHmac(algorithm: string, key: BinaryLike | KeyObject): Hash {
  const k = key instanceof KeyObject ? notSupported('HMAC with a KeyObject') : u8(key);
  return new Hash(hmac.create(hashFn(algorithm), k) as unknown as Updatable);
}

export function hkdfSync(digest: string, ikm: BinaryLike, salt: BinaryLike, info: BinaryLike, keylen: number): ArrayBuffer {
  const r = hkdf(hashFn(digest), u8(ikm), u8(salt), u8(info), keylen);
  return r.buffer.slice(r.byteOffset, r.byteOffset + r.byteLength) as ArrayBuffer;
}

export function getHashes(): string[] {
  return Object.keys(HASHES);
}

// --- AEAD ---------------------------------------------------------------------------------------

const TAG = 16;

function aeadCheck(algorithm: string, key: BinaryLike, iv: BinaryLike, options?: { authTagLength?: number }) {
  if (algorithm.toLowerCase() !== 'chacha20-poly1305') notSupported(`cipher "${algorithm}"`);
  if ((options?.authTagLength ?? TAG) !== TAG) notSupported('authTagLength other than 16');
  const k = u8(key);
  const n = u8(iv);
  if (k.length !== 32) throw new RangeError('Invalid key length');
  if (n.length !== 12) throw new Error('Invalid initialization vector');
  return { k: k.slice(), n: n.slice() };
}

export class Cipher {
  private aad: Uint8Array | undefined;
  private parts: Uint8Array[] = [];
  private tag: Uint8Array | null = null;
  constructor(
    private readonly key: Uint8Array,
    private readonly nonce: Uint8Array,
  ) {}
  setAAD(aad: Uint8Array, _opts?: { plaintextLength?: number }): this {
    this.aad = u8(aad).slice();
    return this;
  }
  update(data: BinaryLike, enc?: Encoding): Buffer {
    if (this.tag) throw new Error('Cipher already finalized');
    this.parts.push(u8(data, enc).slice());
    return Buffer.alloc(0);
  }
  final(): Buffer {
    if (this.tag) throw new Error('Cipher already finalized');
    const sealed = chacha20poly1305(this.key, this.nonce, this.aad).encrypt(concat(this.parts));
    this.tag = sealed.subarray(sealed.length - TAG);
    return toBuf(sealed.subarray(0, sealed.length - TAG));
  }
  getAuthTag(): Buffer {
    if (!this.tag) throw new Error('Invalid state for operation getAuthTag');
    return toBuf(this.tag.slice());
  }
}

export class Decipher {
  private aad: Uint8Array | undefined;
  private parts: Uint8Array[] = [];
  private tag: Uint8Array | null = null;
  private finished = false;
  constructor(
    private readonly key: Uint8Array,
    private readonly nonce: Uint8Array,
  ) {}
  setAAD(aad: Uint8Array, _opts?: { plaintextLength?: number }): this {
    this.aad = u8(aad).slice();
    return this;
  }
  setAuthTag(tag: Uint8Array): this {
    const t = u8(tag);
    if (t.length !== TAG) throw new TypeError(`Invalid authentication tag length: ${t.length}`);
    this.tag = t.slice();
    return this;
  }
  update(data: BinaryLike, enc?: Encoding): Buffer {
    if (this.finished) throw new Error('Decipher already finalized');
    this.parts.push(u8(data, enc).slice());
    return Buffer.alloc(0);
  }
  final(): Buffer {
    if (this.finished) throw new Error('Decipher already finalized');
    this.finished = true;
    if (!this.tag) throw new Error('Unsupported state or unable to authenticate data');
    try {
      return toBuf(chacha20poly1305(this.key, this.nonce, this.aad).decrypt(concat([...this.parts, this.tag])));
    } catch {
      throw new Error('Unsupported state or unable to authenticate data');
    }
  }
}

export function createCipheriv(algorithm: string, key: BinaryLike, iv: BinaryLike, options?: { authTagLength?: number }): Cipher {
  const { k, n } = aeadCheck(algorithm, key, iv, options);
  return new Cipher(k, n);
}

export function createDecipheriv(algorithm: string, key: BinaryLike, iv: BinaryLike, options?: { authTagLength?: number }): Decipher {
  const { k, n } = aeadCheck(algorithm, key, iv, options);
  return new Decipher(k, n);
}

function concat(parts: Uint8Array[]): Uint8Array {
  let len = 0;
  for (const p of parts) len += p.length;
  const r = new Uint8Array(len);
  let o = 0;
  for (const p of parts) {
    r.set(p, o);
    o += p.length;
  }
  return r;
}

// --- keys ---------------------------------------------------------------------------------------

type Curve = 'ed25519' | 'x25519';

// Fixed DER prefixes, exactly what OpenSSL/Node emit (RFC 8410).
const SPKI_PREFIX: Record<Curve, string> = {
  ed25519: '302a300506032b6570032100',
  x25519: '302a300506032b656e032100',
};
const PKCS8_PREFIX: Record<Curve, string> = {
  ed25519: '302e020100300506032b657004220420',
  x25519: '302e020100300506032b656e04220420',
};

function hex(b: Uint8Array): string {
  return toBuf(b).toString('hex');
}

function toPem(der: Uint8Array, label: string): string {
  const b64 = toBuf(der).toString('base64');
  const lines = b64.match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

function fromPem(pem: string): { label: string; der: Uint8Array } {
  const m = /-----BEGIN ([A-Z0-9 ]+)-----([\s\S]*?)-----END \1-----/.exec(pem);
  if (!m) throw new TypeError('error:1E08010C:DECODER routines::unsupported');
  return { label: m[1]!, der: u8(Buffer.from(m[2]!.replace(/\s+/g, ''), 'base64')) };
}

function parseDer(der: Uint8Array, type: 'spki' | 'pkcs8'): { curve: Curve; raw: Uint8Array } {
  const h = hex(der);
  const table = type === 'spki' ? SPKI_PREFIX : PKCS8_PREFIX;
  for (const curve of ['ed25519', 'x25519'] as const) {
    const p = table[curve];
    if (h.length === p.length + 64 && h.startsWith(p)) return { curve, raw: der.slice(p.length / 2) };
  }
  // A PKCS8 header for a curve we know but with extra attributes, or an EC/RSA key.
  notSupported(`${type} key (only Ed25519 and X25519 in their plain RFC 8410 form)`);
}

export interface KeyExportOptions {
  type?: 'spki' | 'pkcs8';
  format?: 'der' | 'pem' | 'jwk';
}

export class KeyObject {
  /** @internal raw 32-byte key (private: the seed / scalar; public: the encoded point). */
  readonly #raw: Uint8Array;
  readonly #curve: Curve;
  readonly type: 'public' | 'private';

  /** @internal use createPublicKey / createPrivateKey / generateKeyPairSync. */
  constructor(type: 'public' | 'private', curve: Curve, raw: Uint8Array) {
    if (raw.length !== 32) throw new TypeError('invalid key length');
    this.type = type;
    this.#curve = curve;
    this.#raw = raw.slice();
  }

  get asymmetricKeyType(): Curve {
    return this.#curve;
  }
  get asymmetricKeyDetails(): Record<string, never> {
    return {};
  }

  /** @internal */
  static raw(k: KeyObject): Uint8Array {
    return k.#raw;
  }

  /** The public half (for a private key) or itself. */
  static publicOf(k: KeyObject): KeyObject {
    if (k.type === 'public') return k;
    const pub = k.#curve === 'ed25519' ? ed25519.getPublicKey(k.#raw) : x25519.getPublicKey(k.#raw);
    return new KeyObject('public', k.#curve, pub);
  }

  export(options: KeyExportOptions & { format: 'pem' }): string;
  export(options?: KeyExportOptions): Buffer;
  export(options: KeyExportOptions = {}): Buffer | string {
    const format = options.format ?? 'pem';
    if (format === 'jwk') {
      const x = toBuf(KeyObject.publicOf(this).#raw).toString('base64url');
      const crv = this.#curve === 'ed25519' ? 'Ed25519' : 'X25519';
      return (this.type === 'private'
        ? { crv, d: toBuf(this.#raw).toString('base64url'), x, kty: 'OKP' }
        : { crv, x, kty: 'OKP' }) as unknown as Buffer;
    }
    const type = options.type ?? (this.type === 'public' ? 'spki' : 'pkcs8');
    if (this.type === 'public' && type !== 'spki') throw new TypeError(`The property 'options.type' is invalid. Received '${type}'`);
    if (this.type === 'private' && type !== 'pkcs8') throw new TypeError(`The property 'options.type' is invalid. Received '${type}'`);
    if ((options as { cipher?: unknown }).cipher) notSupported('encrypted key export');
    const prefix = (type === 'spki' ? SPKI_PREFIX : PKCS8_PREFIX)[this.#curve];
    const der = Buffer.concat([Buffer.from(prefix, 'hex'), toBuf(this.#raw)]);
    if (format === 'der') return der;
    if (format === 'pem') return toPem(der, type === 'spki' ? 'PUBLIC KEY' : 'PRIVATE KEY');
    throw new TypeError(`The property 'options.format' is invalid. Received '${String(format)}'`);
  }

  equals(other: KeyObject): boolean {
    return other instanceof KeyObject && other.type === this.type && other.#curve === this.#curve && hex(other.#raw) === hex(this.#raw);
  }
}

type KeyInput =
  | KeyObject
  | string
  | Uint8Array
  | { key: string | Uint8Array | KeyObject; format?: 'der' | 'pem'; type?: 'spki' | 'pkcs8'; encoding?: Encoding };

function decodeKey(input: KeyInput, want: 'public' | 'private'): KeyObject {
  if (input instanceof KeyObject) {
    if (want === 'public') return KeyObject.publicOf(input);
    if (input.type !== 'private') throw new TypeError('Invalid key object type public, expected private.');
    return input;
  }
  let key: string | Uint8Array | KeyObject;
  let format: 'der' | 'pem' | undefined;
  let type: 'spki' | 'pkcs8' | undefined;
  if (typeof input === 'string' || ArrayBuffer.isView(input)) {
    key = input as string | Uint8Array;
  } else {
    key = input.key;
    format = input.format;
    type = input.type;
    if (typeof key === 'string' && input.encoding && format === 'der') key = u8(key, input.encoding);
  }
  if (key instanceof KeyObject) return decodeKey(key, want);
  if (format === 'der') {
    if (typeof key === 'string') throw new TypeError('DER key must be a Buffer');
    const t = type ?? (want === 'public' ? 'spki' : 'pkcs8');
    if (want === 'private' && t !== 'pkcs8') notSupported(`private key type "${t}"`);
    const { curve, raw } = parseDer(u8(key), t);
    const k = new KeyObject(t === 'spki' ? 'public' : 'private', curve, raw);
    return want === 'public' ? KeyObject.publicOf(k) : k;
  }
  // PEM (string or bytes)
  const pem = typeof key === 'string' ? key : toBuf(u8(key)).toString('utf8');
  const { label, der } = fromPem(pem);
  if (label === 'PUBLIC KEY') {
    if (want === 'private') throw new TypeError('error:1E08010C:DECODER routines::unsupported');
    const { curve, raw } = parseDer(der, 'spki');
    return new KeyObject('public', curve, raw);
  }
  if (label === 'PRIVATE KEY') {
    const { curve, raw } = parseDer(der, 'pkcs8');
    const k = new KeyObject('private', curve, raw);
    return want === 'public' ? KeyObject.publicOf(k) : k;
  }
  notSupported(`PEM "${label}"`);
}

export function createPublicKey(input: KeyInput): KeyObject {
  return decodeKey(input, 'public');
}

export function createPrivateKey(input: KeyInput): KeyObject {
  return decodeKey(input, 'private');
}

export function generateKeyPairSync(type: string, options?: { publicKeyEncoding?: unknown; privateKeyEncoding?: unknown }): {
  publicKey: KeyObject;
  privateKey: KeyObject;
} {
  if (type !== 'ed25519' && type !== 'x25519') notSupported(`generateKeyPairSync("${type}")`);
  if (options?.publicKeyEncoding || options?.privateKeyEncoding) notSupported('generateKeyPairSync with key encodings');
  const seed = secureRandom(32);
  const privateKey = new KeyObject('private', type, seed);
  return { privateKey, publicKey: KeyObject.publicOf(privateKey) };
}

export function generateKeyPair(
  type: string,
  options: undefined | Record<string, unknown>,
  cb: (err: Error | null, publicKey?: KeyObject, privateKey?: KeyObject) => void,
): void {
  try {
    const { publicKey, privateKey } = generateKeyPairSync(type, options);
    queueMicrotask(() => cb(null, publicKey, privateKey));
  } catch (e) {
    queueMicrotask(() => cb(e as Error));
  }
}

function edKey(key: KeyInput, want: 'public' | 'private'): Uint8Array {
  const k = decodeKey(key, want);
  if (k.asymmetricKeyType !== 'ed25519') notSupported(`sign/verify with a ${k.asymmetricKeyType} key`);
  return KeyObject.raw(k);
}

export function sign(algorithm: string | null | undefined, data: BinaryLike, key: KeyInput): Buffer {
  if (algorithm !== null && algorithm !== undefined) notSupported(`sign("${algorithm}") (only Ed25519 with algorithm null)`);
  return toBuf(ed25519.sign(u8(data), edKey(key, 'private')));
}

export function verify(algorithm: string | null | undefined, data: BinaryLike, key: KeyInput, signature: BinaryLike): boolean {
  if (algorithm !== null && algorithm !== undefined) notSupported(`verify("${algorithm}") (only Ed25519 with algorithm null)`);
  const pub = edKey(key, 'public');
  const sig = u8(signature);
  if (sig.length !== 64) return false;
  try {
    // zip215: false = RFC 8032 / OpenSSL strictness (canonical encodings only).
    return ed25519.verify(sig, u8(data), pub, { zip215: false });
  } catch {
    return false;
  }
}

export function diffieHellman(options: { privateKey: KeyObject; publicKey: KeyObject }): Buffer {
  const { privateKey, publicKey } = options;
  if (!(privateKey instanceof KeyObject) || !(publicKey instanceof KeyObject)) throw new TypeError('privateKey and publicKey must be KeyObjects');
  if (privateKey.type !== 'private' || publicKey.type !== 'public') throw new TypeError('Invalid key object type');
  if (privateKey.asymmetricKeyType !== 'x25519' || publicKey.asymmetricKeyType !== 'x25519') notSupported('diffieHellman on keys other than X25519');
  try {
    return toBuf(x25519.getSharedSecret(KeyObject.raw(privateKey), KeyObject.raw(publicKey)));
  } catch {
    // OpenSSL refuses an all-zero (low-order point) result the same way.
    throw new Error('error:1C800066:Provider routines::failed during derivation');
  }
}

export function randomUUID(): string {
  const b = secureRandom(16);
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = hex(b);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export const constants = {};

export default {
  createHash,
  createHmac,
  hkdfSync,
  getHashes,
  randomBytes,
  randomInt,
  randomUUID,
  timingSafeEqual,
  createCipheriv,
  createDecipheriv,
  generateKeyPairSync,
  generateKeyPair,
  createPublicKey,
  createPrivateKey,
  sign,
  verify,
  diffieHellman,
  KeyObject,
  constants,
};
