import ExpoModulesCore
import Qtaskcore
import UIKit

/// The native half of QTask's offline mode on iOS, as JS sees it:
///
/// * the device's own database: KDB's embedded engine, linked in through the Go core
///   (mobile/native/qtaskcore, built by scripts/build-mobile-core.sh), one namespace per
///   collection under Application Support/QTask/kdb;
/// * the Bluetooth radio: the same CoreBluetoothRadio the Mac app uses, speaking the same
///   JSON command/event protocol (src/sync/ble/bridge.ts). On the Mac those messages cross
///   a loopback socket to Node; here they cross the JS bridge, and src/sync/ble/bridge.ts's
///   BridgeRadio drives the radio exactly as it does there.
///
/// Everything that is QTask logic (sync engine, tunnel, pairing) stays in TypeScript.
public class QtaskNativeModule: Module {
  private let radio = CoreBluetoothRadio()

  /// The database belongs to the process, not to this module instance. A JS reload (dev
  /// reload, or an update applied at runtime) makes a new module while the old one may not be
  /// gone yet; KDB holds a file lock, so a second open of the same directory would wait for the
  /// first forever. Every instance shares one handle and one queue instead.
  private enum Shared {
    static let queue = DispatchQueue(label: "com.qtask.store", qos: .userInitiated)
    static var store: QtaskcoreStore?
  }
  private var storeQueue: DispatchQueue { Shared.queue }
  private var store: QtaskcoreStore? {
    get { Shared.store }
    set { Shared.store = newValue }
  }

  public func definition() -> ModuleDefinition {
    Name("QtaskNative")

    Events("onBle")

    OnCreate {
      self.radio.emit = { [weak self] msg in
        guard
          let data = try? JSONSerialization.data(withJSONObject: msg, options: []),
          let line = String(data: data, encoding: .utf8)
        else { return }
        self?.sendEvent("onBle", ["msg": line])
      }
    }

    OnDestroy {
      // The store stays open for the next instance (see Shared); writes are already durable.
      self.radio.reset()
    }

    Constant("coreVersion") { QtaskcoreVersion() }

    // MARK: store

    /// Opens the database (idempotent). Resolves with its directory.
    AsyncFunction("storeOpen") { (promise: Promise) in
      self.storeQueue.async {
        do {
          let dir = try Self.dataDir().appendingPathComponent("kdb", isDirectory: true)
          if self.store == nil {
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            var error: NSError?
            guard let s = QtaskcoreOpen(dir.path, &error) else {
              throw error ?? StoreException("the database did not open")
            }
            self.store = s
          }
          promise.resolve(dir.path)
        } catch {
          promise.reject(StoreException(error.localizedDescription))
        }
      }
    }

    AsyncFunction("storeScan") { (coll: String, promise: Promise) in
      self.onStore(promise) { s in try Self.checked { s.scanJSON(coll, error: $0) } }
    }

    AsyncFunction("storeGet") { (coll: String, key: String, promise: Promise) in
      self.onStore(promise) { s in try Self.checked { s.get(coll, key: key, error: $0) } }
    }

    AsyncFunction("storePut") { (coll: String, key: String, json: String, promise: Promise) in
      self.onStore(promise) { s in
        try s.put(coll, key: key, json: json)
        return nil
      }
    }

    AsyncFunction("storeDelete") { (coll: String, key: String, promise: Promise) in
      self.onStore(promise) { s in
        try s.delete(coll, key: key)
        return nil
      }
    }

    /// A batch of puts and deletes, applied in order: [{op:"put",c,k,doc} | {op:"del",c,k}].
    AsyncFunction("storeApply") { (opsJson: String, promise: Promise) in
      self.onStore(promise) { s in
        try s.apply(opsJson)
        return nil
      }
    }

    AsyncFunction("storeClose") { (promise: Promise) in
      self.storeQueue.async {
        try? self.store?.close()
        self.store = nil
        promise.resolve(nil)
      }
    }

    // MARK: device

    Function("deviceName") { () -> String in
      // iOS 16+ returns the model ("iPhone") without the user-assigned name unless the app
      // holds a special entitlement; that is fine for a device list.
      UIDevice.current.name
    }

    /// Bytes from the system's secure generator, base64. Hermes has no getRandomValues.
    Function("randomBytes") { (count: Int) -> String in
      var bytes = [UInt8](repeating: 0, count: max(0, min(count, 4096)))
      guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else {
        throw StoreException("the system random generator failed")
      }
      return Data(bytes).base64EncodedString()
    }

    // MARK: Bluetooth

    /// One bridge command (src/sync/ble/bridge.ts), as a JSON object string.
    Function("bleCommand") { (json: String) in
      guard
        let data = json.data(using: .utf8),
        let cmd = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
      else { return }
      self.radio.handle(cmd)
    }

    /// JS reloaded or Bluetooth sync was turned off: drop every link and the desired state.
    Function("bleReset") {
      self.radio.reset()
    }
  }

  private func onStore(_ promise: Promise, _ body: @escaping (QtaskcoreStore) throws -> Any?) {
    storeQueue.async {
      guard let s = self.store else {
        promise.reject(StoreException("the database is not open"))
        return
      }
      do {
        promise.resolve(try body(s))
      } catch {
        promise.reject(StoreException(error.localizedDescription))
      }
    }
  }

  /// gomobile imports a Go `(string, error)` with a non-null String result, so Swift sees an
  /// explicit NSError pointer rather than `throws`.
  private static func checked(_ call: (NSErrorPointer) -> String) throws -> String {
    var error: NSError?
    let value = call(&error)
    if let error { throw error }
    return value
  }

  /// Application Support/QTask: backed up, not visible in Files, survives updates.
  private static func dataDir() throws -> URL {
    let base = try FileManager.default.url(
      for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
    let dir = base.appendingPathComponent("QTask", isDirectory: true)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    return dir
  }
}

final class StoreException: GenericException<String> {
  override var reason: String { param }
}
