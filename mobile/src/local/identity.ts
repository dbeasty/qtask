/**
 * This phone's sync identity: an Ed25519 key whose public half names the device (node id)
 * to its peers, the same construction as the Mac's (src/sync/lan/identity.ts), so a phone
 * and a Mac pair with each other.
 *
 * The private key lives in the Keychain (expo-secure-store), never in the database. A
 * phone does not listen on Wi-Fi, so it has no TLS certificate; the pairing record still
 * needs a certificate fingerprint, and gets a fixed value derived from the identity key.
 * A Mac that stores it can never match a certificate with it, which is right: there is
 * nothing on the phone to dial.
 */

import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import * as SecureStore from 'expo-secure-store';
import { nodeIdFromSpki, type DeviceIdentity } from '@qtask/server/sync/lan/identity';

const KEY_ITEM = 'qtask.sync.signKey';

/** Stand-in for a certificate fingerprint on a device that has no TLS listener. */
export function noTlsFingerprint(spki: Uint8Array): string {
  return createHash('sha256').update('qtask-no-tls:').update(spki).digest('hex');
}

export async function loadOrCreatePhoneIdentity(name: string): Promise<DeviceIdentity> {
  let pem = await SecureStore.getItemAsync(KEY_ITEM);
  if (!pem) {
    const pair = generateKeyPairSync('ed25519');
    pem = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    await SecureStore.setItemAsync(KEY_ITEM, pem, {
      keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
    });
  }
  const signKey = createPrivateKey(pem);
  const spki = createPublicKey(signKey).export({ type: 'spki', format: 'der' }) as Buffer;
  return {
    info: {
      nodeId: nodeIdFromSpki(spki),
      name: name.slice(0, 60) || 'iPhone',
      signPub: spki.toString('base64'),
      certFp: noTlsFingerprint(spki),
    },
    signKey,
    tlsKeyPem: '',
    tlsCertPem: '',
    tlsCertDer: Buffer.alloc(0),
  };
}
