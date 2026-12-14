/**
 * The real server sync stack (../src) running on the shims: every `node:*` import in it is
 * mapped to src/shims by jest.moduleNameMapper, and globalThis.Buffer is the npm package,
 * exactly as on Hermes. Ports the essentials of tests/sync-ble-tunnel.test.ts,
 * tests/sync-ble-transport.test.ts and tests/sync-basic.test.ts.
 *
 * Identities are built with the shim (Ed25519 key, `certFp` = sha256 of the name, no TLS
 * material), because the phone has no X.509 support.
 */
import '../install';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import * as crypto from 'node:crypto';
import { Buffer as NpmBuffer } from 'buffer';
import { SimClock, SimWorld } from '@qtask/server/sync/ble/sim';
import {
  acceptTunnel,
  initiateTunnel,
  readFirstRecord,
  RecordPipe,
  type SecureTunnel,
  type TunnelContext,
  type TunnelSecurityEvent,
} from '@qtask/server/sync/ble/tunnel';
import type { GattLink } from '@qtask/server/sync/ble/radio';
import { BleTransport } from '@qtask/server/sync/ble/transport';
import { BridgeRadio, type BridgeMsg } from '@qtask/server/sync/ble/bridge';
import { loadOrCreateIdentity, nodeIdFromSpki, PeerStore, signRecordBody, type DeviceIdentity, type PairingRecord } from '@qtask/server/sync/lan/identity';
import { LanSyncCoordinator } from '@qtask/server/sync/lan/rpc';
import { MemoryDataStore } from '@qtask/server/data/memory/store';
import { SyncEngine } from '@qtask/server/sync/engine';
import { MemoryMetaStore, FileMetaPersistence } from '@qtask/server/sync/meta';
import { SyncDataStore } from '@qtask/server/sync/tracker';
import { LoopbackTransport } from '@qtask/server/sync/transport';
import { existsSync, readFileSync, resetFs } from '../fs';
import { EventEmitter as ShimEventEmitter } from '../events';
import { KeyObject as ShimKeyObject } from '../crypto';

jest.setTimeout(60_000);

function makeIdentity(name: string): DeviceIdentity {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  return {
    info: {
      nodeId: nodeIdFromSpki(spki),
      name,
      signPub: spki.toString('base64'),
      certFp: createHash('sha256').update(`no-tls:${name}`).digest('hex'),
    },
    signKey: privateKey as never,
    tlsKeyPem: '',
    tlsCertPem: '',
    tlsCertDer: Buffer.alloc(0),
  };
}

interface Party {
  identity: DeviceIdentity;
  peers: PeerStore;
}

async function makeParty(name: string): Promise<Party> {
  const identity = makeIdentity(name);
  return { identity, peers: await PeerStore.open(identity, null) };
}

async function pair(a: Party, b: Party): Promise<PairingRecord> {
  const body = { v: 1 as const, ts: 1_700_000_000_000, a: a.identity.info, b: b.identity.info };
  const rec: PairingRecord = { ...body, sigA: signRecordBody(a.identity, body), sigB: signRecordBody(b.identity, body) };
  await a.peers.add(rec);
  await b.peers.add(rec);
  return rec;
}

// --- two GattLinks back to back on the virtual clock (tests/helpers/ble-pipe.ts, trimmed) -------

type Tap = (chunk: Buffer, index: number) => Buffer[];

class End implements GattLink {
  readonly sent: Buffer[] = [];
  other!: End;
  tap: Tap | null = null;
  private count = 0;
  private dataHandler: ((c: Uint8Array) => void) | null = null;
  private early: Uint8Array[] = [];
  private closeHandlers: Array<(e?: Error) => void> = [];
  private writable: Array<() => void> = [];
  private closedFlag = false;
  readonly maxChunk: number;
  constructor(
    readonly id: string,
    readonly role: 'central' | 'peripheral',
    readonly mtu: number,
    private readonly clock: SimClock,
  ) {
    this.maxChunk = mtu - 3;
  }
  tryWrite(chunk: Uint8Array): boolean {
    if (this.closedFlag) throw new Error('link closed');
    if (chunk.length > this.maxChunk || chunk.length < 1) throw new Error(`bad chunk size ${chunk.length}`);
    const c = Buffer.from(chunk);
    this.sent.push(c);
    for (const piece of this.tap ? this.tap(c, this.count++) : [c]) {
      this.clock.schedule(this.clock.now() + 5, 'radio', () => this.other.receive(piece));
    }
    return true;
  }
  onWritable(h: () => void): void {
    if (this.closedFlag) queueMicrotask(h);
    else this.writable.push(h);
  }
  onData(h: (c: Uint8Array) => void): void {
    this.dataHandler = h;
    for (const c of this.early.splice(0)) h(c);
  }
  receive(c: Buffer): void {
    if (this.closedFlag) return;
    if (this.dataHandler) this.dataHandler(c);
    else this.early.push(c);
  }
  onClose(h: (e?: Error) => void): void {
    if (this.closedFlag) h();
    else this.closeHandlers.push(h);
  }
  close(): void {
    this.finish();
    this.clock.schedule(this.clock.now() + 5, 'radio', () => this.other.finish());
  }
  finish(): void {
    if (this.closedFlag) return;
    this.closedFlag = true;
    for (const w of this.writable.splice(0)) w();
    for (const h of this.closeHandlers.splice(0)) h();
  }
  get closed(): boolean {
    return this.closedFlag;
  }
}

async function tunnelRig(mtu = 185) {
  const clock = new SimClock();
  const a = await makeParty('A');
  const b = await makeParty('B');
  await pair(a, b);
  const central = new End('central', 'central', mtu, clock);
  const peripheral = new End('peripheral', 'peripheral', mtu, clock);
  central.other = peripheral;
  peripheral.other = central;
  const events = { a: [] as TunnelSecurityEvent[], b: [] as TunnelSecurityEvent[] };
  const ctxA: TunnelContext = { ...a, timers: clock, handshakeTimeoutMs: 5000, onSecurity: (e) => events.a.push(e) };
  const ctxB: TunnelContext = { ...b, timers: clock, handshakeTimeoutMs: 5000, onSecurity: (e) => events.b.push(e) };
  const pa = new RecordPipe(central, clock, { stallMs: 3000 });
  const pb = new RecordPipe(peripheral, clock, { stallMs: 3000 });
  const respond = (async () => {
    const first = await readFirstRecord(pb, ctxB);
    if (first.kind !== 'hello') throw new Error('unexpected pairing hello');
    return acceptTunnel(pb, ctxB, first.rec);
  })();
  respond.catch(() => undefined);
  const init = initiateTunnel(pa, ctxA, a.peers.get(b.identity.info.nodeId)!);
  init.catch(() => undefined);
  const [ta, tb] = (await clock.drive(Promise.all([init, respond]))) as [SecureTunnel, SecureTunnel];
  return { clock, a, b, central, peripheral, events, ta, tb };
}

describe('BLE tunnel on the shims', () => {
  it('handshake between paired devices: both learn the peer and show the same six digits', async () => {
    const r = await tunnelRig();
    expect(r.ta.peer.nodeId).toBe(r.b.identity.info.nodeId);
    expect(r.tb.peer.nodeId).toBe(r.a.identity.info.nodeId);
    expect(r.ta.sas).toMatch(/^\d{6}$/);
    expect(r.ta.sas).toBe(r.tb.sas);
  });

  it.each([23, 185, 517])('carries messages both ways at MTU %i, never plaintext on the air', async (mtu) => {
    const r = await tunnelRig(mtu);
    const gotA: Buffer[] = [];
    const gotB: Buffer[] = [];
    r.ta.onData((p) => gotA.push(Buffer.from(p)));
    r.tb.onData((p) => gotB.push(Buffer.from(p)));
    const msgs = [1, mtu - 3, 3 * (mtu - 3) + 1, 5000].map((n) => randomBytes(n));
    const secret = Buffer.from('the-quick-brown-fox-must-not-appear-on-air');
    msgs.push(secret);
    await r.clock.drive(
      (async () => {
        for (const m of msgs) await r.ta.send(m);
        for (const m of msgs) await r.tb.send(m);
      })(),
    );
    await r.clock.until(() => gotA.length === msgs.length && gotB.length === msgs.length);
    expect(gotB.map((b) => b.toString('hex'))).toEqual(msgs.map((m) => m.toString('hex')));
    expect(gotA.map((b) => b.toString('hex'))).toEqual(msgs.map((m) => m.toString('hex')));
    for (const c of [...r.central.sent, ...r.peripheral.sent]) expect(c.length).toBeLessThanOrEqual(mtu - 3);
    expect(Buffer.concat([...r.central.sent, ...r.peripheral.sent]).includes(secret)).toBe(false);
  });

  it('a tampered (bit-flipped) record ends the tunnel and delivers nothing', async () => {
    const r = await tunnelRig();
    const got: Buffer[] = [];
    r.tb.onData((p) => got.push(Buffer.from(p)));
    let n = 0;
    r.central.tap = (c) => {
      const out = Buffer.from(c);
      if (n++ === 0) out[out.length - 1]! ^= 0x01;
      return [out];
    };
    await r.clock.drive(r.ta.send(Buffer.from('hello there')));
    await r.clock.until(() => r.tb.closed);
    expect(got).toHaveLength(0);
    expect(r.events.b.some((e) => e.reason === 'record-rejected')).toBe(true);
  });

  it('a replayed record is rejected', async () => {
    const r = await tunnelRig();
    const got: string[] = [];
    r.tb.onData((p) => got.push(Buffer.from(p).toString()));
    r.central.tap = (c, i) => [c, ...(i === 0 ? [c] : [])];
    await r.clock.drive(r.ta.send(Buffer.from('pay 10 euros')));
    await r.clock.until(() => r.tb.closed);
    expect(got).toEqual(['pay 10 euros']);
  });

  it('an unpaired initiator is refused', async () => {
    const clock = new SimClock();
    const a = await makeParty('A');
    const b = await makeParty('B');
    const rec = await pair(a, b);
    const stranger = await makeParty('B'); // B's PeerStore never heard of this one
    await stranger.peers.add(
      (() => {
        const body = { ...rec, b: stranger.identity.info, a: a.identity.info };
        return { ...body, sigA: signRecordBody(a.identity, body), sigB: signRecordBody(stranger.identity, body) };
      })(),
    );
    const central = new End('c', 'central', 185, clock);
    const peripheral = new End('p', 'peripheral', 185, clock);
    central.other = peripheral;
    peripheral.other = central;
    const pa = new RecordPipe(central, clock);
    const pb = new RecordPipe(peripheral, clock);
    const ctxB: TunnelContext = { ...b, timers: clock, handshakeTimeoutMs: 5000 };
    const resp = readFirstRecord(pb, ctxB).then((f) => acceptTunnel(pb, ctxB, f.rec as never));
    resp.catch(() => undefined);
    // stranger dials B pretending B is its peer: B does not know it
    const fakePeerOfStranger = { ...stranger.peers.get(a.identity.info.nodeId)! };
    const init = initiateTunnel(pa, { ...stranger, timers: clock, handshakeTimeoutMs: 5000 }, fakePeerOfStranger);
    init.catch(() => undefined);
    await expect(clock.drive(resp)).rejects.toMatchObject({ code: expect.stringMatching(/unpaired|misdirected/) });
  });
});

// --- BleTransport over the simulated radio ---------------------------------------------------

interface Device extends Party {
  name: string;
  ble: BleTransport;
  store: SyncDataStore;
  engine: SyncEngine;
  coordinator: LanSyncCoordinator;
  errors: string[];
}

const devices: Device[] = [];
afterEach(async () => {
  await Promise.all(devices.splice(0).map((d) => d.ble.stop().catch(() => undefined)));
});

async function makeDevice(w: SimWorld, name: string): Promise<Device> {
  const party = await makeParty(name);
  const radio = w.createRadio(name);
  const ble = new BleTransport({ ...party, radio, timers: w.clock, backoff: { minMs: 1000, maxMs: 15_000 } });
  const meta = new MemoryMetaStore({ nodeId: name });
  const store = new SyncDataStore(new MemoryDataStore(), meta);
  const engine = new SyncEngine({ store, meta, role: 'device' });
  await engine.init();
  const errors: string[] = [];
  const coordinator = new LanSyncCoordinator(engine, ble, { onError: (_p, e) => void errors.push(e.message) });
  const d: Device = { ...party, name, ble, store, engine, coordinator, errors };
  devices.push(d);
  coordinator.start();
  await ble.start();
  return d;
}

async function digest(d: Device) {
  const docs = (await d.store.collection('tasks').find({})).map((x) => ({ id: String(x._id), title: x.title }));
  docs.sort((a, b) => (a.id < b.id ? -1 : 1));
  return JSON.stringify(docs);
}

describe('BleTransport pairing + sync over the simulated radio, on the shims', () => {
  it('SAS flow: same six digits on both screens, then the devices link and sync', async () => {
    const w = new SimWorld({}, 1);
    const a = await makeDevice(w, 'A');
    const b = await makeDevice(w, 'B');
    const shownA: string[] = [];
    const shownB: string[] = [];
    const inv = a.ble.openPairing({ confirmSas: async (sas) => (shownA.push(sas), true) });
    const found = await w.drive(b.ble.findPairable(3000));
    expect(found).toHaveLength(1);
    expect(found[0]!.nodeId).toBe(a.identity.info.nodeId);
    expect(found[0]!.name).toBe('A');
    const [pa, pb] = await w.drive(
      Promise.all([inv.result, b.ble.pairWith({ deviceId: found[0]!.deviceId }, { confirmSas: async (sas) => (shownB.push(sas), true) })]),
    );
    expect(shownA).toHaveLength(1);
    expect(shownA[0]).toMatch(/^\d{6}$/);
    expect(shownB).toEqual(shownA);
    expect(pa.nodeId).toBe(b.identity.info.nodeId);
    expect(pb.nodeId).toBe(a.identity.info.nodeId);
    expect(a.peers.get(b.identity.info.nodeId)).toBeTruthy();
    expect(b.peers.get(a.identity.info.nodeId)).toBeTruthy();

    await w.until(() => a.ble.links().some((l) => l.peerId === b.identity.info.nodeId) && b.ble.links().some((l) => l.peerId === a.identity.info.nodeId), {
      what: 'link',
    });
    await w.advance(2500);
    for (let i = 0; i < 5; i++) await a.store.collection('tasks').create({ _id: `a-${i}`, userId: 'u1', title: `from A ${i} ${'x'.repeat(200)}` });
    await b.store.collection('tasks').create({ _id: 'b-0', userId: 'u1', title: 'from B' });
    await w.drive(a.coordinator.syncNow());
    await w.until(async () => {
      const [da, db] = await Promise.all([digest(a), digest(b)]);
      return da === db && JSON.parse(da).length === 6;
    }, { what: 'convergence' });
    expect(a.errors).toEqual([]);
  });

  it('SAS flow: a user pressing "no" pairs nothing', async () => {
    const w = new SimWorld({}, 2);
    const a = await makeDevice(w, 'A');
    const b = await makeDevice(w, 'B');
    const inv = a.ble.openPairing({ confirmSas: async () => true });
    const found = await w.drive(b.ble.findPairable(3000));
    const joined = b.ble.pairWith({ deviceId: found[0]!.deviceId }, { confirmSas: async () => false });
    joined.catch(() => undefined);
    await expect(w.drive(joined)).rejects.toBeInstanceOf(Error);
    expect(a.peers.list()).toHaveLength(0);
    expect(b.peers.list()).toHaveLength(0);
    inv.cancel();
  });

  it('QR flow: pairing link with a base64url secret', async () => {
    const w = new SimWorld({}, 3);
    const a = await makeDevice(w, 'A');
    const b = await makeDevice(w, 'B');
    const inv = a.ble.openPairing();
    expect(inv.parts.secret).toMatch(/^[A-Za-z0-9_-]+$/);
    const [pa] = await w.drive(Promise.all([inv.result, b.ble.pairWith({ link: inv.link })]));
    expect(pa.nodeId).toBe(b.identity.info.nodeId);
  });
});

// --- SyncEngine over LoopbackTransport --------------------------------------------------------

describe('SyncEngine on the shims', () => {
  async function peer(name: string) {
    const inner = new MemoryDataStore();
    const meta = new MemoryMetaStore({ nodeId: name });
    const store = new SyncDataStore(inner, meta);
    const engine = new SyncEngine({ store, meta, role: 'device' });
    await engine.init();
    return { inner, meta, store, engine };
  }

  it('replicates a create, an edit and a delete between two engines', async () => {
    const a = await peer('a');
    const b = await peer('b');
    const sync = async () => {
      await a.engine.syncWith(new LoopbackTransport(b.engine.service()));
      await b.engine.syncWith(new LoopbackTransport(a.engine.service()));
    };
    const created = await a.store.collection('tasks').create({ userId: 'u1', title: 'one', due: new Date('2026-01-01') });
    await sync();
    const onB = await b.inner.collection('tasks').findById(String(created._id));
    expect(onB?.title).toBe('one');
    expect(onB?.due).toBeInstanceOf(Date);

    await b.store.collection('tasks').updateOne({ _id: created._id }, { $set: { title: 'two' } });
    await sync();
    expect((await a.inner.collection('tasks').findById(String(created._id)))?.title).toBe('two');

    await a.store.collection('tasks').deleteOne({ _id: created._id });
    await sync();
    expect(await b.inner.collection('tasks').findById(String(created._id))).toBeNull();

    const again = await a.engine.syncWith(new LoopbackTransport(b.engine.service()));
    expect(again.pushed + again.pulled).toBe(0);
  });

  it('FileMetaPersistence (durable mode) writes through the fs shim', async () => {
    resetFs();
    const { meta, persistence } = await FileMetaPersistence.open('/data/sync/meta.json', { nodeId: 'p', durable: true });
    expect(meta).toBeInstanceOf(MemoryMetaStore);
    await persistence.flush();
    expect(existsSync('/data/sync/meta.json')).toBe(true);
    expect(JSON.parse(readFileSync('/data/sync/meta.json', 'utf8') as string)).toBeTruthy();
    const again = await FileMetaPersistence.open('/data/sync/meta.json');
    expect(again.meta.nodeId).toBe(meta.nodeId);
  });
});

// --- BridgeRadio (bridge.ts) loads and works with node:net stubbed ---------------------------

describe('BridgeRadio on the shims', () => {
  it('constructs, attaches, and handles state / discovered messages', () => {
    const sent: BridgeMsg[] = [];
    const radio = new BridgeRadio();
    const states: string[] = [];
    const found: Array<{ deviceId: string; rssi?: number }> = [];
    radio.onState((s) => states.push(s));
    radio.onDiscovered((d) => found.push(d));
    radio.attach((m) => sent.push(m));
    expect(sent[0]).toEqual({ t: 'hello', v: 1 });
    radio.feed({ t: 'state', state: 'on' });
    radio.feed({ t: 'state', state: 'bogus' });
    radio.feed({ t: 'discovered', device: 'dev-1', rssi: -60 });
    radio.feed({ t: 'discovered', device: 42 });
    expect(states).toEqual(['on']);
    expect(radio.state).toBe('on');
    expect(found).toEqual([{ deviceId: 'dev-1', rssi: -60 }]);
  });

  it('node:net is a stub that refuses to listen', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const net = require('node:net') as typeof import('net');
    expect(() => net.createServer()).toThrow(/not available on this platform/);
  });
});

describe('the shims are what the server code got', () => {
  it('identity.ts got the crypto shim: TLS (EC) identities are refused, as on the phone', async () => {
    let saved: string | null = null;
    await expect(loadOrCreateIdentity({ load: async () => null, save: async (d) => void (saved = d) }, 'x')).rejects.toThrow(/not supported/);
    expect(saved).toBeNull();
    expect(makeIdentity('k').signKey).toBeInstanceOf(ShimKeyObject);
  });

  it('ble/transport.ts got the events shim', () => {
    expect(Object.getPrototypeOf(BleTransport.prototype)).toBe(ShimEventEmitter.prototype);
  });

  it('Buffers coming out of the server modules are the npm package', () => {
    expect(Buffer).toBe(NpmBuffer);
    expect(typeof crypto.hkdfSync).toBe('function');
  });
});
