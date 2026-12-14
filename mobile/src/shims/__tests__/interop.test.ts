/**
 * The shims against REAL Node: every primitive the sync code uses must produce bytes Node
 * accepts and accept bytes Node produces. `node:*` specifiers are mapped to the shims in
 * jest.moduleNameMapper; the bare names 'crypto' / 'zlib' are not, so they are Node itself.
 */
import '../install';
import * as shim from 'node:crypto';
import * as shimZlib from 'node:zlib';
import { promisify } from 'node:util';
import { EventEmitter } from 'node:events';
import * as path from 'node:path';
import { Buffer as NpmBuffer } from 'buffer';
import * as localShim from '../crypto';

const node = jest.requireActual('crypto') as typeof import('crypto');
const nodeZlib = jest.requireActual('zlib') as typeof import('zlib');
const NodeBuffer = (jest.requireActual('node:buffer') as typeof import('buffer')).Buffer;

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');

describe('wiring', () => {
  it('node:crypto is the shim, crypto is Node', () => {
    expect(shim.createHash).toBe(localShim.createHash);
    expect(node.createHash).not.toBe(localShim.createHash);
    expect(typeof (node as unknown as { webcrypto: unknown }).webcrypto).toBe('object');
  });
  it('globalThis.Buffer is the npm buffer package', () => {
    expect(globalThis.Buffer).toBe(NpmBuffer);
    expect(NpmBuffer).not.toBe(NodeBuffer);
    expect(Buffer.from('x') instanceof NpmBuffer).toBe(true);
  });
  it('shim results are Buffers of that package', () => {
    expect(shim.randomBytes(8)).toBeInstanceOf(NpmBuffer);
    expect(shim.createHash('sha256').update('x').digest()).toBeInstanceOf(NpmBuffer);
  });
});

describe('Buffer base64url (patched into buffer@6.0.3)', () => {
  const bytes = Buffer.from([0xfb, 0xff, 0xbf, 0x00, 0x01, 0xfe, 0x3e]);
  it('encodes like Node', () => {
    const want = NodeBuffer.from(bytes).toString('base64url');
    expect(bytes.toString('base64url')).toBe(want);
    expect(bytes.toString('base64url')).not.toMatch(/[+/=]/);
  });
  it('decodes like Node', () => {
    const s = node.randomBytes(37).toString('base64url');
    expect(hex(Buffer.from(s, 'base64url'))).toBe(hex(NodeBuffer.from(s, 'base64url')));
    expect(Buffer.byteLength(s, 'base64url')).toBe(37);
    expect(Buffer.isEncoding('base64url')).toBe(true);
  });
  it('round-trips random data', () => {
    for (let n = 0; n < 40; n++) {
      const b = shim.randomBytes(n);
      expect(Buffer.from(b.toString('base64url'), 'base64url').equals(b)).toBe(true);
    }
  });
  it('other Buffer methods the sync code uses', () => {
    const b = Buffer.alloc(12);
    b.writeBigUInt64BE(0x0102030405060708n, 4);
    expect(b.toString('hex')).toBe('000000000102030405060708');
    expect(Buffer.from('a1b2c3', 'hex').readUIntBE(0, 3)).toBe(0xa1b2c3);
    expect(Buffer.from([0, 0, 1, 0]).readUInt32BE(0)).toBe(256);
    expect(Buffer.from('abcdef').subarray(2)).toBeInstanceOf(NpmBuffer);
    expect(Buffer.from('hello world').includes(Buffer.from('lo w'))).toBe(true);
  });
});

describe('hashes', () => {
  const inputs = ['', 'abc', 'x'.repeat(1000), Buffer.from(node.randomBytes(333))];
  it.each(['sha256', 'sha1', 'sha512'])('%s equals Node', (alg) => {
    for (const i of inputs) {
      expect(shim.createHash(alg).update(i).digest('hex')).toBe(node.createHash(alg).update(i).digest('hex'));
    }
    // multi-update, mixed types
    const a = shim.createHash(alg).update('part1').update(Buffer.from('part2')).digest('base64');
    const b = node.createHash(alg).update('part1').update(Buffer.from('part2')).digest('base64');
    expect(a).toBe(b);
  });
  it('hmac-sha256 equals Node (several key sizes)', () => {
    for (const klen of [0, 16, 32, 64, 65, 200]) {
      const key = node.randomBytes(klen);
      const msg = node.randomBytes(100);
      expect(shim.createHmac('sha256', key).update('I').update(msg).digest('hex')).toBe(
        node.createHmac('sha256', key).update('I').update(msg).digest('hex'),
      );
    }
  });
  it('hkdfSync equals Node and returns an ArrayBuffer', () => {
    for (const n of [4, 32, 64, 100]) {
      const ikm = node.randomBytes(32);
      const salt = node.randomBytes(32);
      const a = shim.hkdfSync('sha256', ikm, salt, 'qtask-ble-v1 sas', n);
      const b = node.hkdfSync('sha256', ikm, salt, 'qtask-ble-v1 sas', n);
      expect(Object.prototype.toString.call(a)).toBe('[object ArrayBuffer]');
      expect(hex(new Uint8Array(a))).toBe(hex(new Uint8Array(b)));
    }
  });
});

describe('timingSafeEqual / randomBytes', () => {
  it('compares and throws on length mismatch like Node', () => {
    expect(shim.timingSafeEqual(Buffer.from('abc'), Buffer.from('abc'))).toBe(true);
    expect(shim.timingSafeEqual(Buffer.from('abc'), Buffer.from('abd'))).toBe(false);
    expect(() => shim.timingSafeEqual(Buffer.from('a'), Buffer.from('ab'))).toThrow(RangeError);
  });
  it('randomBytes gives the right length and is not constant', () => {
    expect(shim.randomBytes(0).length).toBe(0);
    expect(shim.randomBytes(70_000).length).toBe(70_000);
    expect(shim.randomBytes(16).equals(shim.randomBytes(16))).toBe(false);
  });
});

describe('Ed25519', () => {
  it('shim signs, Node verifies; Node signs, shim verifies', () => {
    const msg = Buffer.from('qtask-ble-v1 sig I transcript');
    const s = shim.generateKeyPairSync('ed25519');
    const sig = shim.sign(null, msg, s.privateKey);
    expect(sig.length).toBe(64);
    const nodePub = node.createPublicKey({ key: s.publicKey.export({ type: 'spki', format: 'der' }), format: 'der', type: 'spki' });
    expect(node.verify(null, msg, nodePub, sig)).toBe(true);
    expect(node.verify(null, Buffer.from('other'), nodePub, sig)).toBe(false);

    const n = node.generateKeyPairSync('ed25519');
    const nsig = node.sign(null, msg, n.privateKey);
    const shimPub = shim.createPublicKey({ key: n.publicKey.export({ type: 'spki', format: 'der' }), format: 'der', type: 'spki' });
    expect(shim.verify(null, msg, shimPub, nsig)).toBe(true);
    const bad = Buffer.from(nsig);
    bad[10]! ^= 1;
    expect(shim.verify(null, msg, shimPub, bad)).toBe(false);
    expect(shim.verify(null, msg, shimPub, nsig.subarray(0, 63))).toBe(false);
  });

  it('signatures are deterministic and identical to Node for the same key', () => {
    const n = node.generateKeyPairSync('ed25519');
    const pem = n.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
    const sk = shim.createPrivateKey(pem);
    const msg = node.randomBytes(200);
    expect(hex(shim.sign(null, msg, sk))).toBe(hex(node.sign(null, msg, n.privateKey)));
  });

  it('SPKI / PKCS8, DER and PEM exports are byte-identical to Node for the same key', () => {
    for (let i = 0; i < 5; i++) {
      const s = shim.generateKeyPairSync('ed25519');
      const pkcs8Der = s.privateKey.export({ type: 'pkcs8', format: 'der' });
      const nPriv = node.createPrivateKey({ key: pkcs8Der, format: 'der', type: 'pkcs8' });
      expect(hex(pkcs8Der)).toBe(hex(nPriv.export({ type: 'pkcs8', format: 'der' })));
      expect(s.privateKey.export({ type: 'pkcs8', format: 'pem' })).toBe(nPriv.export({ type: 'pkcs8', format: 'pem' }));
      const nPub = node.createPublicKey(nPriv);
      expect(hex(s.publicKey.export({ type: 'spki', format: 'der' }))).toBe(hex(nPub.export({ type: 'spki', format: 'der' })));
      expect(s.publicKey.export({ type: 'spki', format: 'pem' })).toBe(nPub.export({ type: 'spki', format: 'pem' }));
    }
  });

  it('accepts Node-made PEM / DER keys the ways identity.ts loads them', () => {
    const n = node.generateKeyPairSync('ed25519');
    const pem = n.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
    const sk = shim.createPrivateKey(pem);
    expect(sk.type).toBe('private');
    expect(sk.asymmetricKeyType).toBe('ed25519');
    const spki = shim.createPublicKey(sk).export({ type: 'spki', format: 'der' });
    expect(hex(spki)).toBe(hex(n.publicKey.export({ type: 'spki', format: 'der' })));
    expect(spki.toString('base64')).toBe((n.publicKey.export({ type: 'spki', format: 'der' }) as Buffer).toString('base64'));
    const pubPem = n.publicKey.export({ type: 'spki', format: 'pem' }) as string;
    expect(shim.createPublicKey(pubPem).type).toBe('public');
  });

  it('refuses what it cannot do, clearly', () => {
    expect(() => shim.generateKeyPairSync('ec', { namedCurve: 'prime256v1' } as never)).toThrow(/not supported/);
    const s = shim.generateKeyPairSync('ed25519');
    expect(() => shim.sign('sha256', Buffer.from('x'), s.privateKey)).toThrow(/not supported/);
    const ec = node.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    expect(() => shim.createPrivateKey(ec.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string)).toThrow(/not supported/);
  });
});

describe('X25519', () => {
  const PREFIX = Buffer.from('302a300506032b656e032100', 'hex');
  it('diffieHellman agrees shim <-> Node', () => {
    for (let i = 0; i < 5; i++) {
      const s = shim.generateKeyPairSync('x25519');
      const n = node.generateKeyPairSync('x25519');
      const sRaw = s.publicKey.export({ type: 'spki', format: 'der' }).subarray(12);
      const nRaw = (n.publicKey.export({ type: 'spki', format: 'der' }) as Buffer).subarray(12);
      const a = shim.diffieHellman({
        privateKey: s.privateKey,
        publicKey: shim.createPublicKey({ key: Buffer.concat([PREFIX, nRaw]), format: 'der', type: 'spki' }),
      });
      const b = node.diffieHellman({
        privateKey: n.privateKey,
        publicKey: node.createPublicKey({ key: Buffer.concat([PREFIX, sRaw]), format: 'der', type: 'spki' }),
      });
      expect(a.length).toBe(32);
      expect(hex(a)).toBe(hex(b));
    }
  });
  it('key exports byte-identical to Node', () => {
    const s = shim.generateKeyPairSync('x25519');
    const der = s.privateKey.export({ type: 'pkcs8', format: 'der' });
    const n = node.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
    expect(s.privateKey.export({ type: 'pkcs8', format: 'pem' })).toBe(n.export({ type: 'pkcs8', format: 'pem' }));
    expect(hex(s.publicKey.export({ type: 'spki', format: 'der' }))).toBe(hex(node.createPublicKey(n).export({ type: 'spki', format: 'der' })));
  });
  it('rejects a low-order public key (all-zero shared secret)', () => {
    const s = shim.generateKeyPairSync('x25519');
    const zero = shim.createPublicKey({ key: Buffer.concat([PREFIX, Buffer.alloc(32)]), format: 'der', type: 'spki' });
    expect(() => shim.diffieHellman({ privateKey: s.privateKey, publicKey: zero })).toThrow();
  });
});

describe('chacha20-poly1305', () => {
  const seal = (c: typeof shim | typeof node, key: Buffer, nonce: Buffer, aad: Buffer, plain: Buffer) => {
    const x = c.createCipheriv('chacha20-poly1305', key, nonce, { authTagLength: 16 });
    x.setAAD(aad, { plaintextLength: plain.length });
    const ct = Buffer.concat([x.update(plain), x.final()]);
    return Buffer.concat([ct, x.getAuthTag()]);
  };
  const open = (c: typeof shim | typeof node, key: Buffer, nonce: Buffer, aad: Buffer, sealed: Buffer) => {
    const d = c.createDecipheriv('chacha20-poly1305', key, nonce, { authTagLength: 16 });
    d.setAAD(aad, { plaintextLength: sealed.length - 16 });
    d.setAuthTag(sealed.subarray(sealed.length - 16));
    return Buffer.concat([d.update(sealed.subarray(0, sealed.length - 16)), d.final()]);
  };

  it('shim seals, Node opens; Node seals, shim opens; identical bytes', () => {
    for (const n of [0, 1, 15, 16, 17, 64, 1000, 5000]) {
      const key = Buffer.from(node.randomBytes(32));
      const nonce = Buffer.alloc(12);
      nonce.writeBigUInt64BE(BigInt(n * 7), 4);
      const aad = Buffer.from([0x10 + (n % 5)]);
      const plain = Buffer.from(node.randomBytes(n));
      const a = seal(shim, key, nonce, aad, plain);
      const b = seal(node, key, nonce, aad, plain);
      expect(hex(a)).toBe(hex(b));
      expect(hex(open(node, key, nonce, aad, a))).toBe(hex(plain));
      expect(hex(open(shim, key, nonce, aad, b))).toBe(hex(plain));
    }
  });

  it('authentication failures: tag, ciphertext, AAD, nonce', () => {
    const key = Buffer.from(node.randomBytes(32));
    const nonce = Buffer.alloc(12, 1);
    const aad = Buffer.from([0x05]);
    const sealed = seal(node, key, nonce, aad, Buffer.from('pay 10 euros'));
    const flipTag = Buffer.from(sealed);
    flipTag[flipTag.length - 1]! ^= 1;
    const flipCt = Buffer.from(sealed);
    flipCt[0]! ^= 1;
    expect(() => open(shim, key, nonce, aad, flipTag)).toThrow(/unable to authenticate/);
    expect(() => open(shim, key, nonce, aad, flipCt)).toThrow(/unable to authenticate/);
    expect(() => open(shim, key, nonce, Buffer.from([0x06]), sealed)).toThrow(/unable to authenticate/);
    expect(() => open(shim, key, Buffer.alloc(12, 2), aad, sealed)).toThrow(/unable to authenticate/);
    expect(open(shim, key, nonce, aad, sealed).toString()).toBe('pay 10 euros');
  });
});

describe('zlib (raw deflate)', () => {
  const deflateAsync = promisify(shimZlib.deflateRaw) as (b: Uint8Array) => Promise<Buffer>;
  const inflateAsync = promisify(shimZlib.inflateRaw) as (b: Uint8Array, o: { maxOutputLength: number }) => Promise<Buffer>;
  const text = Buffer.from(JSON.stringify(Array.from({ length: 300 }, (_, i) => ({ _id: `task-${i}`, title: 'Review the quarterly report', done: i % 3 === 0 }))));

  it('promisified round trip, as framing.ts uses it', async () => {
    const z = await deflateAsync(text);
    expect(z.length).toBeLessThan(text.length / 4);
    const back = await inflateAsync(z, { maxOutputLength: 1 << 20 });
    expect(back.equals(text)).toBe(true);
    expect(back).toBeInstanceOf(NpmBuffer);
  });

  it('interoperates with Node zlib in both directions', async () => {
    for (const input of [Buffer.alloc(0), Buffer.from('a'), text, Buffer.from(node.randomBytes(5000))]) {
      const fromShim = await deflateAsync(input);
      expect(nodeZlib.inflateRawSync(fromShim).equals(input)).toBe(true);
      const fromNode = nodeZlib.deflateRawSync(input);
      expect((await inflateAsync(fromNode, { maxOutputLength: 1 << 20 })).equals(input)).toBe(true);
    }
  });

  it('maxOutputLength fails like Node (RangeError ERR_BUFFER_TOO_LARGE), also for a bomb', async () => {
    const z = nodeZlib.deflateRawSync(text);
    await expect(inflateAsync(z, { maxOutputLength: 100 })).rejects.toMatchObject({ name: 'RangeError', code: 'ERR_BUFFER_TOO_LARGE' });
    // Node agrees
    expect(() => nodeZlib.inflateRawSync(z, { maxOutputLength: 100 })).toThrow(expect.objectContaining({ code: 'ERR_BUFFER_TOO_LARGE' }));
    const bomb = nodeZlib.deflateRawSync(Buffer.alloc(50 * 1024 * 1024));
    await expect(inflateAsync(bomb, { maxOutputLength: 1 << 20 })).rejects.toMatchObject({ code: 'ERR_BUFFER_TOO_LARGE' });
    // exactly at the limit is fine
    expect((await inflateAsync(z, { maxOutputLength: text.length })).length).toBe(text.length);
  });

  it('garbage and truncated input reject', async () => {
    await expect(inflateAsync(Buffer.from([0xff, 0xff, 0xff, 0xff]), { maxOutputLength: 1000 })).rejects.toBeInstanceOf(Error);
    const z = nodeZlib.deflateRawSync(text);
    await expect(inflateAsync(z.subarray(0, z.length - 5), { maxOutputLength: 1 << 20 })).rejects.toBeInstanceOf(Error);
  });

  it('callbacks are asynchronous', () => {
    let called = false;
    shimZlib.deflateRaw(Buffer.from('x'), () => void (called = true));
    expect(called).toBe(false);
  });
});

describe('events / path / util', () => {
  it('EventEmitter basics and unhandled error', () => {
    const e = new EventEmitter();
    const got: unknown[] = [];
    e.on('security', (x) => got.push(x));
    e.once('security', (x) => got.push(`once:${String(x)}`));
    e.emit('security', 1);
    e.emit('security', 2);
    expect(got).toEqual([1, 'once:1', 2]);
    expect(() => e.emit('error', new Error('boom'))).toThrow('boom');
    class Sub extends EventEmitter {}
    const s = new Sub();
    const h = jest.fn();
    s.on('x', h);
    s.off('x', h);
    expect(s.emit('x')).toBe(false);
  });
  it('path matches POSIX Node', () => {
    const np = jest.requireActual('path') as typeof import('path');
    for (const p of ['/a/b/c.json', 'a/b/', '/', 'file', '/a//b/../c/./d.txt', '']) {
      expect(path.dirname(p)).toBe(np.posix.dirname(p));
      expect(path.basename(p)).toBe(np.posix.basename(p));
      expect(path.extname(p)).toBe(np.posix.extname(p));
      expect(path.normalize(p)).toBe(np.posix.normalize(p));
    }
    expect(path.join('/data', 'sync', '../paired-peers.json')).toBe(np.posix.join('/data', 'sync', '../paired-peers.json'));
    expect(path.join('', '')).toBe(np.posix.join('', ''));
  });
});
