/**
 * `node:net` stub for Hermes. ble/bridge.ts imports `createServer` for BleBridgeServer (the
 * Mac app's loopback socket); the phone only uses its BridgeRadio class, so loading the
 * module must work but actually listening must fail loudly.
 */

function unavailable(what: string): never {
  const e = new Error(`node:net ${what} is not available on this platform`) as Error & { code: string };
  e.code = 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM';
  throw e;
}

export function createServer(..._args: unknown[]): never {
  return unavailable('createServer');
}
export function createConnection(..._args: unknown[]): never {
  return unavailable('createConnection');
}
export const connect = createConnection;
export function isIP(s: string): 0 | 4 | 6 {
  if (/^(\d{1,3}\.){3}\d{1,3}$/.test(s)) return 4;
  if (/^[0-9a-f:]+$/i.test(s) && s.includes(':')) return 6;
  return 0;
}
export class Server {
  constructor() {
    unavailable('Server');
  }
}
export class Socket {
  constructor() {
    unavailable('Socket');
  }
}

export default { createServer, createConnection, connect, isIP, Server, Socket };
