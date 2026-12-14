import Foundation

/// Chunks waiting for the radio. CoreBluetooth takes a write-without-response or a
/// notification only while its own queue has room (`canSendWriteWithoutResponse`,
/// `updateValue` returning true); this holds the rest and counts what the stack accepted,
/// which is exactly what the bridge's `acked` message reports back to Node.
public struct ChunkQueue {
  private var chunks: [Data] = []
  private var head = 0
  public init() {}

  public var count: Int { chunks.count - head }
  public var isEmpty: Bool { count == 0 }

  public mutating func enqueue(_ chunk: Data) { chunks.append(chunk) }

  /// Offers chunks to `send` in order until it refuses (returns false) or the queue is empty.
  /// Returns how many were accepted. A refused chunk stays at the front.
  @discardableResult
  public mutating func pump(send: (Data) -> Bool) -> Int {
    var accepted = 0
    while head < chunks.count {
      if !send(chunks[head]) { break }
      head += 1
      accepted += 1
    }
    if head > 64 && head * 2 > chunks.count {
      chunks.removeFirst(head)
      head = 0
    }
    return accepted
  }

  public mutating func removeAll() {
    chunks.removeAll()
    head = 0
  }
}
