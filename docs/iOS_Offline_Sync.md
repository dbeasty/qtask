# QTask for iPhone: offline database, server sync, Bluetooth sharing

Status: **built, simulator-tested for the local database and server sync; Bluetooth not yet run on two real phones.** Branch `feat/ios-offline-sync`.

This is Phase 7 of `docs/Offline_Desktop_P2P_Plan.md` ("phones"), done the way zolik's app does it: an embedded Go core for the database, an Expo native module for the radio, and everything that is QTask logic in TypeScript shared with the server.

## What the app does now

- **Works with no network.** Tasks and projects live in KDB on the phone. Reads and writes never wait for the server.
- **Syncs with the server** when signed in to a server that runs the sync hub (`/api/sync`). Changes made offline for days go up on the next connection, and other people's changes to shared projects come down. Conflicting edits to the same field: the later one wins and the loser is kept in the task's activity (`sync_conflict`), as on the Mac.
- **Multiple users.** The server decides what each account may read and write (`HubAuthorizer`: your own data, plus every project you own or collaborate on, with each role's limits). A phone only ever holds its owner's data and the projects shared with them.
- **Bluetooth between two QTask apps**, with no network at all:
  - *Your own devices* (same account, or both used without an account): everything syncs.
  - *Another person's device* (different accounts): only projects you **both** belong to, and only what each person's role allows. Nothing else leaves the phone.
- **Use without an account.** "Use offline without an account" on the sign-in screen. Signing in later moves the device's tasks into the account.

## How it is built

```
Screens ─► api/client.ts ─┬─ remote: REST (old behaviour; Expo Go; servers without the hub)
                          └─ local:  src/local/localApi.ts
                                        │  (server document shapes, server permission rules)
                          SyncDataStore (src/sync/tracker.ts, tracks writes)
                                        │
                          MemoryDataStore (src/data/memory) ──write-through──► KDB on device
                                        │                                    (Go core, mobile/native)
                          SyncEngine (src/sync/engine.ts, role device)
                           ├─ DeviceSyncClient ─► HttpSyncTransport ─► server /api/sync
                           └─ LanSyncCoordinator ─► BleTransport ─► BridgeRadio
                                                                       │ Expo events
                                                    CoreBluetoothRadio.swift (same file as the Mac app)
```

| Piece | Where | Reused from |
|---|---|---|
| On-device KDB | `mobile/native/qtaskcore` (Go, gomobile), built by `scripts/build-mobile-core.sh` into `mobile/modules/qtask-native/ios/Qtaskcore.xcframework` (not checked in) | zolik `server/internal/db/kdb.go` and `scripts/build-mobile-core.sh`; KDB `go/mobile/kdbsync` |
| Native module | `mobile/modules/qtask-native` (store calls, Bluetooth bridge, Info.plist plugin) | zolik `modules/zolik-nearby` layout; `CoreBluetoothRadio.swift`, `BleProfile.swift`, `ChunkQueue` copied from `client-macos` |
| Sync engine, merge, hub protocol, BLE tunnel + pairing, transport, coordinator | `src/sync/**` imported unchanged through the `@qtask/server` alias | the server and Mac app |
| Node built-ins on Hermes | `mobile/src/shims/*` (`node:crypto` on `@noble/*`, `node:zlib` on `fflate`, `node:fs` on KDB) | the `@noble` libraries zolik ships |
| Local API, runtime, session | `mobile/src/local/*` | `src/local/sync.ts` (owner rules, pairing state, relaying) |
| Sync screen | `mobile/src/screens/SyncScreen.tsx` | the Mac's Devices & Sync page |

Notes:

- **Device identity**: an Ed25519 key in the Keychain; the node id is derived exactly as on the Mac, so phones and Macs pair with each other over Bluetooth. A phone has no Wi‑Fi listener and no TLS certificate; its pairing record carries a fixed stand-in fingerprint.
- **Sync records and paired peers** are the Mac's files (`sync/meta.json`, `sync/paired-peers.json`, ...) stored as documents in a `_files` KDB collection through the `node:fs` shim, so the server code that writes them is unchanged.
- **Durability**: every write reaches KDB in order (batched per tick); sync records and documents are flushed before anything is sent to a peer or the server, the rule `src/local/README.md` sets.
- **Pairing**: Bluetooth only, six-digit code shown on both screens ("Let a device pair" on one, "Find a device" on the other). The QR flow exists in the protocol but the phone has no scanner screen yet.
- **History**: the phone opens KDB with `HistoryModeNone` (`mobile/native/qtaskcore/store.go`). The sync engine rewrites its clock and peer cursors on every change and keeps its own history, so keeping every KDB version forever would only fill the disk.
- **One store per process**: the native module keeps the KDB handle and its queue process-wide, so a JS reload (fast refresh, dev menu) reuses the open store instead of blocking on KDB's directory lock.
- **Default project**: only the account-less phone makes its own "Project One". A signed-in account's default comes from the server; on sign-in an unused local default is dropped rather than uploaded as a second one.
- **Server code on the phone**: the hub's permission checks live in `src/sync/authorizer.ts` (no express), so the phone bundles them without the server's router.

### Shopping and photos offline

- **Shopping** (`mobile/src/local/localShopping.ts`): items, stores, where things are, usual items, suggestions and Finish trip run on the phone with the server's own rules and helpers. Items merge one by one, so two people checking off the same list offline both keep their changes. Item memory (last price, unit, store) stays on the device and is never synced.
- **An executor's Finish trip** goes to the server, because finishing removes items and over sync only editors may do that. It needs a connection.
- **Photos** (`localPhotos.ts`, `photoStorage.ts`): a photo is a file in the app's document folder (metadata stripped) plus an `attachments` document. The bytes sync by `sha256` after each round: everything with the server, thumbnails only over Bluetooth. A photo whose bytes have not arrived shows its thumbnail, or loads from the server, or says "Photo not synced yet". Files of deleted photos are swept.
- **Reading a list, receipt or tag** runs on the server: the phone syncs first, asks, then syncs the result back. Not offered without an account.

### Sharing with another person over Bluetooth

The Mac refuses to sync two different accounts peer to peer (`ownerDecision` → `refuse`). The phone instead runs **shared mode** for that case:

1. Each device tells the other its account id in the sync hello; it is pinned to the paired device on first contact, and a different claim later is refused.
2. Neither side pulls from the other. Each side **pushes**, and the receiver checks every document with the server's own `HubAuthorizer` for the sender's account, against the receiver's copy of the project (owner, collaborators, roles). A viewer cannot edit, an executor can only report progress, nobody writes into a project they are not in.
   Who is asking is the device the encrypted link authenticated, not the id a request names; a device that has not said whose it is gets nothing.
3. Before pushing, the sender drops every document whose scope is not a project the other person belongs to, so private tasks never cross the link. Photo bytes follow the same rule in both directions.
4. When either phone next reaches the server, the server checks the same rules again with its own state.

Limit: the account id a device claims is trusted after a human confirmed the pairing code; it is not signed by the server. A device that lied about its account at pairing could act as that account inside projects the victim shares with it. Server-signed account attestations would close this; see "Open items".

## Running it

```bash
scripts/build-mobile-core.sh        # Go core → Qtaskcore.xcframework (needs gomobile and ../kdb)
cd mobile && npm install
npx expo prebuild --platform ios    # generates ios/ (not checked in)
cd ios && LANG=en_US.UTF-8 pod install && cd ..
npx expo run:ios                    # simulator; a device needs a signing team
```

Tests: `cd mobile && npx jest` (shims against real `node:crypto`, the BLE tunnel and pairing over the simulated radio, a sync round, the write-through store); `cd mobile/native && go test ./...` (the KDB store).

## What was verified

On the iOS Simulator (iPhone 16), against a local server with the hub on and two test accounts:

- Offline without an account: projects and tasks are created, survive killing the app, and live in KDB (`Application Support/QTask/kdb`).
- Signing in adopts the offline data into the account and uploads it; projects shared by another user sync down with their tasks.
- Two users in one project: changes from the other user (made through the web API) appear on the phone, and the phone's new tasks and status changes appear for the other user.
- Server down: edits keep working, the Sync screen says the changes stay on the phone, and **Sync now** sends them once the server is back.
- Reinstall and sign in: the account's data comes back from the server.
- Bluetooth: the switch reaches the Swift radio, which reports that the Simulator has no Bluetooth. Phone-to-phone sharing was only exercised by the automated tests (the BLE tunnel, pairing and shared-mode rules run over a simulated radio), not on hardware.

Shopping and photos (simulator, iOS 26.5, Release build, local server, real vision model `gemma4:26b-a4b`):

- With no account: a list with items, aisles and check-offs, and a receipt photo stored on the phone; all still there after a restart.
- Signing in: the list and the photo's bytes reach the server unchanged, and the server's photos land on the phone.
- Reading the receipt from the phone, applying the prices, finishing the trip, and the remembered price on the next "milk".
- Not tried: the camera (the Simulator has none), an executor's account, and anything over Bluetooth on real phones.

**Hermes is not V8.** `Buffer.subarray()` returned a plain `Uint8Array` on the phone, so photos failed there while every Jest test passed. `src/shims/buffer.ts` fixes it, and `offlineShopping.test.ts` makes V8 behave the same way.

Tests: mobile `tsc` and Jest, the server's sync/hub/BLE suites, and `go test` for the Go core (including that its namespaces keep no history).

## Server side

The hub is off by default. To let phones sync with a server:

- `QTASK_SYNC_HUB=true` and `QTASK_SYNC_META_PATH=/data/qtask-sync-meta.json` (without the path, a restart re-baselines every document and phones re-send their state).
- Without the hub the app detects it (`GET /api/sync/status` fails) and stays an online client.

## Open items

- **Deleting a whole project doesn't reach the phones (server bug, existing hub code).** `HubAuthorizer.readableScopes()` lists only projects that still exist, so once a project is deleted (on the web or by another device) its tombstone, and its tasks' tombstones, are never pulled. Deleting single tasks syncs fine. The fix needs the hub to remember who could read a project after it is gone (persisted with the sync records).
- **Non-default server sessions don't survive a relaunch.** `AuthContext.bootstrap()` points every launch at `DEFAULT_SERVER_URL` on purpose, so a session on another server needs signing in again. Not an issue on qtask.dev.
- **Real Bluetooth.** The iOS Simulator has no Bluetooth. The radio code is the Mac's, never run on hardware either (`docs/sync-ble-transport.md`). Needs two iPhones (or an iPhone and a Mac) for: discovery, MTU and throughput, the six-digit pairing, background behaviour, and the shared-mode rules end to end.
- **Mac ↔ phone across accounts**: the Mac still refuses; give `src/local/sync.ts` the same shared mode.
- **Account attestation** for shared mode (above).
- **Token refresh**: the server session expires; sync then shows "Sign in again". Same as before offline mode.
- **Invites and notifications** stay online-only (they are server workflows).
- **Android**: the module has no Android side yet (zolik's Kotlin radio is the starting point).
