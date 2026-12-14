import React, { useCallback, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { useAuth } from '../auth/AuthContext';
import { useOfflineStatus } from '../hooks/useOfflineStatus';
import type { PairingState, PeerView } from '../local/runtime';

const runtime = () => (require('../local/runtime') as typeof import('../local/runtime')).offline;

function ago(iso?: string): string {
  if (!iso) return 'never';
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(iso).toLocaleDateString();
}

const CLOUD_LABEL: Record<string, string> = {
  off: 'Not connected',
  idle: 'Up to date',
  syncing: 'Syncing…',
  offline: 'Waiting for the network',
  error: 'Error',
  'signed-out': 'Sign in again to sync',
  stopped: 'Stopped',
};

export function SyncScreen() {
  const { offlineMode, offlineCapable, accountless, startSignIn, serverUrl } = useAuth();
  const status = useOfflineStatus();
  const [busy, setBusy] = useState(false);

  const run = useCallback(async (fn: () => Promise<void> | void) => {
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      Alert.alert('QTask', (e as Error).message);
    } finally {
      setBusy(false);
    }
  }, []);

  if (!offlineCapable) {
    return (
      <View style={styles.center}>
        <Text style={styles.muted}>
          Offline mode and Bluetooth sharing need the QTask app build. This build (Expo Go) only works online.
        </Text>
      </View>
    );
  }
  if (!offlineMode || !status) {
    return (
      <View style={styles.center}>
        <Text style={styles.muted}>
          This server ({serverUrl}) does not offer sync, so tasks are read from it directly and need a connection.
          Ask its administrator to turn on the sync hub (QTASK_SYNC_HUB=true).
        </Text>
      </View>
    );
  }
  if (!status.ready) {
    return (
      <View style={styles.center}>
        <ActivityIndicator />
      </View>
    );
  }

  const bleOff = status.bluetooth.enabled && status.bluetooth.radio !== 'on' && status.bluetooth.radio !== 'unknown';

  return (
    <ScrollView contentContainerStyle={styles.container}>
      <Text style={styles.section}>This device</Text>
      <View style={styles.card}>
        <Text style={styles.title}>{status.deviceName}</Text>
        <Text style={styles.muted}>
          {status.documents} item(s) stored on this device · {status.pendingChanges} change(s) not yet on the server
        </Text>
      </View>

      <Text style={styles.section}>Server</Text>
      <View style={styles.card}>
        {accountless ? (
          <>
            <Text style={styles.muted}>Your tasks are on this device only. Sign in to back them up and use them on other devices.</Text>
            <TouchableOpacity style={styles.button} onPress={startSignIn} accessibilityRole="button">
              <Text style={styles.buttonText}>Sign in to sync</Text>
            </TouchableOpacity>
          </>
        ) : (
          <>
            <Text style={styles.title}>{CLOUD_LABEL[status.cloud.state] ?? status.cloud.state}</Text>
            <Text style={styles.muted}>
              {status.cloud.hubUrl ?? serverUrl} · last synced {ago(status.cloud.lastSyncedAt)}
            </Text>
            {status.cloud.state === 'offline' ? (
              <Text style={styles.muted}>
                Can't reach the server. Changes stay on this phone and are sent when it is back.
              </Text>
            ) : status.cloud.lastError ? (
              <Text style={styles.error}>{status.cloud.lastError}</Text>
            ) : null}
            <TouchableOpacity
              style={styles.button}
              disabled={busy}
              onPress={() => run(() => runtime().syncNow())}
              accessibilityRole="button"
            >
              <Text style={styles.buttonText}>Sync now</Text>
            </TouchableOpacity>
          </>
        )}
      </View>

      <Text style={styles.section}>Bluetooth</Text>
      <View style={styles.card}>
        <View style={styles.row}>
          <View style={{ flex: 1 }}>
            <Text style={styles.title}>Sync with nearby devices</Text>
            <Text style={styles.muted}>
              Works with no internet. Your own devices get everything; another person's device gets only the projects you share.
            </Text>
          </View>
          <Switch
            value={status.bluetooth.enabled}
            onValueChange={(v) => run(() => runtime().setBluetooth(v))}
            accessibilityLabel="Bluetooth sync"
          />
        </View>
        {bleOff ? (
          <Text style={styles.error}>
            Bluetooth is {status.bluetooth.radio}. {status.bluetooth.radio === 'unauthorized' ? 'Allow it for QTask in Settings.' : ''}
          </Text>
        ) : null}
        {status.bluetooth.enabled ? (
          <Pairing pairing={status.pairing} busy={busy} run={run} />
        ) : null}
      </View>

      {status.peers.length ? <Text style={styles.section}>Paired devices</Text> : null}
      {status.peers.map((p) => (
        <Peer key={p.nodeId} peer={p} run={run} />
      ))}

      {status.events.length ? <Text style={styles.section}>Activity</Text> : null}
      {status.events.slice(0, 10).map((e, i) => (
        <Text key={`${e.at}-${i}`} style={[styles.event, e.kind === 'error' && styles.error]}>
          {new Date(e.at).toLocaleTimeString()} · {e.message}
        </Text>
      ))}
    </ScrollView>
  );
}

function Pairing({
  pairing,
  busy,
  run,
}: {
  pairing: PairingState | null;
  busy: boolean;
  run: (fn: () => Promise<void> | void) => Promise<void>;
}) {
  const rt = runtime();
  if (!pairing || ['paired', 'failed', 'cancelled'].includes(pairing.phase)) {
    return (
      <View>
        {pairing?.phase === 'paired' ? <Text style={styles.ok}>Paired with {pairing.peerName}.</Text> : null}
        {pairing?.phase === 'failed' ? <Text style={styles.error}>Pairing failed: {pairing.error}</Text> : null}
        <View style={styles.row}>
          <TouchableOpacity style={[styles.button, styles.half]} disabled={busy} onPress={() => run(() => rt.openPairing())}>
            <Text style={styles.buttonText}>Let a device pair</Text>
          </TouchableOpacity>
          <TouchableOpacity style={[styles.button, styles.half]} disabled={busy} onPress={() => run(() => rt.findNearby())}>
            <Text style={styles.buttonText}>Find a device</Text>
          </TouchableOpacity>
        </View>
      </View>
    );
  }
  return (
    <View style={styles.pairing}>
      {pairing.phase === 'waiting' ? (
        <Text style={styles.muted}>
          Visible for pairing until {pairing.expiresAt ? new Date(pairing.expiresAt).toLocaleTimeString() : 'soon'}. On the other
          device, open Sync, turn on Bluetooth and tap “Find a device”.
        </Text>
      ) : null}
      {pairing.phase === 'scanning' ? (
        <View style={styles.row}>
          <ActivityIndicator />
          <Text style={styles.muted}>  Looking for devices that are ready to pair…</Text>
        </View>
      ) : null}
      {pairing.phase === 'choose' ? (
        pairing.nearby?.length ? (
          pairing.nearby.map((d) => (
            <TouchableOpacity key={d.deviceId} style={styles.choice} onPress={() => run(() => rt.pairWith(d.deviceId))}>
              <Text style={styles.title}>{d.name ?? `Device ${d.nodeId.slice(0, 6)}`}</Text>
            </TouchableOpacity>
          ))
        ) : (
          <Text style={styles.muted}>No device found. Make sure the other one tapped “Let a device pair” and is close by.</Text>
        )
      ) : null}
      {pairing.phase === 'connecting' ? (
        <View style={styles.row}>
          <ActivityIndicator />
          <Text style={styles.muted}>  Connecting…</Text>
        </View>
      ) : null}
      {pairing.phase === 'confirm' ? (
        <View>
          <Text style={styles.muted}>Does {pairing.peerName ?? 'the other device'} show the same code?</Text>
          <Text style={styles.sas} accessibilityLabel={`Code ${pairing.sas?.split('').join(' ')}`}>
            {pairing.sas}
          </Text>
          <View style={styles.row}>
            <TouchableOpacity style={[styles.button, styles.half]} onPress={() => rt.confirmPairing(true)}>
              <Text style={styles.buttonText}>Same code</Text>
            </TouchableOpacity>
            <TouchableOpacity style={[styles.button, styles.half, styles.secondary]} onPress={() => rt.confirmPairing(false)}>
              <Text style={[styles.buttonText, styles.secondaryText]}>Different</Text>
            </TouchableOpacity>
          </View>
        </View>
      ) : null}
      <TouchableOpacity onPress={() => rt.cancelPairing()} style={styles.link}>
        <Text style={styles.linkText}>Cancel</Text>
      </TouchableOpacity>
    </View>
  );
}

function Peer({ peer, run }: { peer: PeerView; run: (fn: () => Promise<void> | void) => Promise<void> }) {
  const trust =
    peer.trust === 'shared' ? 'Another person · shared projects only' : peer.trust === 'trusted' ? 'Your device · everything' : 'Not met yet';
  return (
    <View style={styles.card}>
      <View style={styles.row}>
        <View style={{ flex: 1 }}>
          <Text style={styles.title}>
            {peer.name} {peer.connected ? '● connected' : ''}
          </Text>
          <Text style={styles.muted}>
            {trust} · last synced {ago(peer.lastSyncedAt)}
          </Text>
          {peer.lastError ? <Text style={styles.error}>{peer.lastError}</Text> : null}
        </View>
        <TouchableOpacity
          accessibilityRole="button"
          accessibilityLabel={`Unpair ${peer.name}`}
          onPress={() =>
            Alert.alert('Unpair', `Stop syncing with ${peer.name}?`, [
              { text: 'Cancel', style: 'cancel' },
              { text: 'Unpair', style: 'destructive', onPress: () => void run(() => runtime().unpair(peer.nodeId)) },
            ])
          }
        >
          <Text style={styles.danger}>Unpair</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { padding: 16, paddingBottom: 48 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 },
  section: { fontSize: 13, fontWeight: '600', color: '#666', textTransform: 'uppercase', marginTop: 20, marginBottom: 8 },
  card: { backgroundColor: '#fff', borderRadius: 10, padding: 14, marginBottom: 8, borderWidth: StyleSheet.hairlineWidth, borderColor: '#ddd' },
  row: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  title: { fontSize: 16, fontWeight: '600', color: '#111' },
  muted: { fontSize: 13, color: '#666', marginTop: 4 },
  error: { fontSize: 13, color: '#b00020', marginTop: 4 },
  ok: { fontSize: 13, color: '#1b7f3b', marginTop: 4 },
  event: { fontSize: 12, color: '#444', marginBottom: 4 },
  button: { backgroundColor: '#2563eb', borderRadius: 8, paddingVertical: 10, alignItems: 'center', marginTop: 12 },
  half: { flex: 1 },
  secondary: { backgroundColor: '#eef2ff' },
  secondaryText: { color: '#2563eb' },
  buttonText: { color: '#fff', fontWeight: '600' },
  pairing: { marginTop: 12 },
  choice: { paddingVertical: 12, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: '#ddd' },
  sas: { fontSize: 40, fontWeight: '700', letterSpacing: 8, textAlign: 'center', marginVertical: 12, fontVariant: ['tabular-nums'] },
  link: { alignItems: 'center', marginTop: 12 },
  linkText: { color: '#2563eb' },
  danger: { color: '#b00020', fontWeight: '600' },
});
