import Foundation

/// Sparse, byte-addressed index. Never split a CRLF, a quoted CSV field, or a
/// UTF-16 code unit across pages. No array indexed by every row of a large file.
final class TablePages {
  private struct Chunk {
    let end: UInt64
    let count: Int
  }
  private let lock = NSLock()
  private var chunks: [Chunk] = []
  private var complete = false
  private var partialTail = false
  private var journalFailure: String?
  private var journalVersion = 0
  private var journalWritten = 0
  private var failure: String?
  private var stop = false
  private var total = 0
  private var started = false
  private var fraction = 0.0
  private var source: URL
  private var version: TableStamp
  private let encoding: TableEncoding
  private let format: String
  private let draft: URL
  private var hasStaged = false
  private let draftQueue = DispatchQueue(label: "markpdf.table.journal", qos: .utility)
  private let handle: FileHandle?

  init(url: URL, stamp: TableStamp, encoding: TableEncoding, format: String) {
    source = url
    version = stamp
    self.encoding = encoding
    self.format = format
    handle = try? FileHandle(forReadingFrom: url)
    let root = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
      .appendingPathComponent("MarkPDF/TableDrafts", isDirectory: true)
    try? FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    draft = root.appendingPathComponent(
      "\(stamp.identity)-\(stamp.length)-\(stamp.modified.timeIntervalSince1970)-\(encoding.rawValue).json"
    )
  }
  // Staged pages are scoped to this exact source version. The journal only
  // contains short IDs even if a replacement changes every page in the file.
  private var staged: URL { draft.deletingPathExtension().appendingPathExtension("pages") }
  private let marker = "\u{0}page:"
  func stage(_ text: String) throws -> String {
    let id = UUID().uuidString
    try FileManager.default.createDirectory(at: staged, withIntermediateDirectories: true)
    try Data(text.utf8).write(to: staged.appendingPathComponent(id), options: .atomic)
    lock.withLock { hasStaged = true }
    return marker + id
  }
  func resolve(_ raw: String) throws -> String {
    guard raw.hasPrefix(marker) else { return raw }
    guard let id = UUID(uuidString: String(raw.dropFirst(marker.count))) else {
      throw TableError.conflict
    }
    return try String(contentsOf: staged.appendingPathComponent(id.uuidString), encoding: .utf8)
  }
  var recovered: String? {
    guard let data = try? Data(contentsOf: draft),
      (try? JSONDecoder().decode([String: String].self, from: data)) != nil
    else { return nil }
    return String(data: data, encoding: .utf8)
  }
  func remember(_ snapshot: String) {
    let url = draft
    let revision = lock.withLock {
      journalVersion += 1
      return journalVersion
    }
    draftQueue.async { [self] in
      guard lock.withLock({ revision == journalVersion }) else { return }
      do {
        if snapshot.isEmpty {
          if FileManager.default.fileExists(atPath: url.path) {
            try FileManager.default.removeItem(at: url)
          }
        } else {
          try Data(snapshot.utf8).write(to: url, options: .atomic)
        }
        lock.withLock {
          journalWritten = revision
          journalFailure = nil
        }
      } catch { lock.withLock { journalFailure = error.localizedDescription } }
    }
  }
  deinit {
    // Cancelled previews are not drafts. Clean their staged pages only when
    // there is no recoverable journal referring to this source version.
    if hasStaged && !FileManager.default.fileExists(atPath: draft.path) {
      try? FileManager.default.removeItem(at: staged)
    }
  }
  func relocate(_ url: URL) { lock.withLock { source = url } }
  func cancel() { lock.withLock { stop = true } }
  var progress: Double { lock.withLock { fraction } }
  func start() {
    guard
      lock.withLock({
        if started { return false }
        started = true
        return true
      })
    else { return }
    DispatchQueue.global(qos: .utility).async {
      do { try self.build() } catch {
        self.lock.withLock { self.failure = error.localizedDescription }
      }
    }
  }
  var info: [String: Any] {
    lock.withLock {
      var data: [String: Any] = [
        "pages": chunks.count, "rows": total, "done": complete,
        "bytes": chunks.last?.end ?? 0, "size": version.length,
      ]
      data["partial"] = partialTail
      data["draft"] = journalWritten == journalVersion && journalVersion > 0
      if let journalFailure { data["journalError"] = journalFailure }
      if let failure { data["error"] = failure }
      return data
    }
  }

  private func build() throws {
    guard let handle else { throw CocoaError(.fileReadNoPermission) }
    let limit = version.length
    let unit = encoding.unit
    let csv = !["jsonl", "ndjson"].contains(format)
    var offset: UInt64 = 0
    var start: UInt64 = 0
    var count = 0
    var quote = false
    var cr = false
    var last: UInt64 = 0
    func record(_ end: UInt64) {
      last = end
      count += 1
      if count >= 8192 || end - start >= 512 * 1024 {
        let part = Chunk(end: end, count: count)
        lock.withLock {
          chunks.append(part)
          total += part.count
        }
        start = end
        count = 0
      }
    }
    while offset < limit {
      if lock.withLock({ stop }) { throw CancellationError() }
      let n = Int(min(limit - offset, 1024 * 1024))
      var data = Data(count: n)
      let read = data.withUnsafeMutableBytes {
        pread(handle.fileDescriptor, $0.baseAddress, n, off_t(offset))
      }
      guard read == n, n % unit == 0 else { throw TableError.conflict }
      data.withUnsafeBytes { (buffer: UnsafeRawBufferPointer) in
        let p = buffer.baseAddress!.assumingMemoryBound(to: UInt8.self)
        var i = 0
        while i < n {
          let ch: UInt8
          if unit == 1 {
            ch = p[i]
          } else if encoding == .little {
            ch = p[i + 1] == 0 ? p[i] : 255
          } else {
            ch = p[i] == 0 ? p[i + 1] : 255
          }
          if cr {
            if ch != 10 { record(offset + UInt64(i)) }
            cr = false
          }
          if csv && ch == 34 { quote.toggle() }
          if !quote {
            if ch == 13 { cr = true }
            if ch == 10 { record(offset + UInt64(i + unit)) }
          }
          i += unit
        }
      }
      offset += UInt64(n)
      if offset - start > 32_000_000 { throw TableError.invalid("单条记录过长或引号未闭合，已停止索引。") }
    }
    var partial = quote
    if !csv && last < limit {
      let n = Int(limit - last)
      var tail = Data(count: n)
      let got = tail.withUnsafeMutableBytes {
        pread(handle.fileDescriptor, $0.baseAddress, n, off_t(last))
      }
      guard got == n else { throw TableError.conflict }
      if let text = try? encoding.decode(tail),
        !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      {
        partial =
          (try? JSONSerialization.jsonObject(with: Data(text.utf8), options: .fragmentsAllowed))
          == nil
      } else {
        partial = true
      }
    }
    if partial && last == 0 { throw TableError.invalid("首条记录尚未写完，请刷新后重试。") }
    if last < limit && !partial { record(limit) }
    lock.withLock {
      partialTail = partial
      if count > 0 {
        chunks.append(Chunk(end: last, count: count))
        total += count
      }
      complete = true
    }
  }

  func read(_ index: Int) throws -> [String: Any] {
    let (start, end, count) = try lock.withLock { () throws -> (UInt64, UInt64, Int) in
      guard chunks.indices.contains(index) else { throw TableError.invalid("索引尚未就绪") }
      return (index == 0 ? 0 : chunks[index - 1].end, chunks[index].end, chunks[index].count)
    }
    guard let handle else { throw TableError.conflict }
    let n = Int(end - start)
    var data = Data(count: n)
    let got = data.withUnsafeMutableBytes {
      pread(handle.fileDescriptor, $0.baseAddress, n, off_t(start))
    }
    guard got == n else { throw TableError.conflict }
    return ["text": try encoding.decode(data), "count": count, "index": index]
  }

  /// Use a sibling temporary file. Check for append, truncation or replacement
  /// again after the long copy. Never truncate the data producer's descriptor.
  func commit(_ snapshot: String, to target: URL, copy: Bool, utf8: Bool = false) throws {
    guard !utf8 || copy else { throw TableError.conflict }
    let changes = try JSONDecoder().decode([String: String].self, from: Data(snapshot.utf8))
    let (parts, origin, stamp) = try lock.withLock { () throws -> ([Chunk], URL, TableStamp) in
      guard complete, failure == nil else { throw TableError.invalid("请等索引完成再保存。") }
      if partialTail && !copy { throw TableError.invalid("末条记录尚未完成，仅可导出已完成的记录。") }
      stop = false
      fraction = 0
      return (chunks, source, version)
    }
    if copy && target.resolvingSymlinksInPath() == origin.resolvingSymlinksInPath() {
      throw TableError.conflict
    }
    guard let handle, !parts.isEmpty,
      changes.keys.allSatisfy({ parts.indices.contains(Int($0) ?? -1) })
    else {
      throw TableError.invalid("无效的分页修改")
    }
    let original = try TableStamp(origin)
    guard
      original == stamp
        || (copy && original.identity == stamp.identity && original.length > stamp.length)
    else {
      throw TableError.conflict
    }
    let temp = target.deletingLastPathComponent().appendingPathComponent(
      ".markpdf-\(UUID().uuidString)")
    guard
      FileManager.default.createFile(
        atPath: temp.path, contents: nil, attributes: [.posixPermissions: 0o600])
    else {
      throw CocoaError(.fileWriteNoPermission)
    }
    defer { try? FileManager.default.removeItem(at: temp) }
    let out = try FileHandle(forWritingTo: temp)
    defer { try? out.close() }
    var start: UInt64 = 0
    for (i, part) in parts.enumerated() {
      if lock.withLock({
        fraction = Double(i) / Double(parts.count)
        return stop
      }) {
        throw CancellationError()
      }
      if let replacement = changes[String(i)] {
        let text = try resolve(replacement)
        try out.write(contentsOf: utf8 ? Data(text.utf8) : encoding.encode(text))
      } else {
        let n = Int(part.end - start)
        var data = Data(count: n)
        let read = data.withUnsafeMutableBytes {
          pread(handle.fileDescriptor, $0.baseAddress, n, off_t(start))
        }
        guard read == n else { throw TableError.conflict }
        if utf8 && encoding != .utf8 {
          try out.write(contentsOf: Data(encoding.decode(data).utf8))
        } else {
          try out.write(contentsOf: data)
        }
      }
      start = part.end
    }
    try out.synchronize()
    guard !lock.withLock({ stop }) else { throw CancellationError() }
    let finalStamp = try TableStamp(origin)
    guard
      finalStamp == original
        || (copy && finalStamp.identity == original.identity && finalStamp.length > original.length)
    else { throw TableError.conflict }
    if FileManager.default.fileExists(atPath: target.path) {
      _ = try FileManager.default.replaceItemAt(target, withItemAt: temp)
    } else {
      try FileManager.default.moveItem(at: temp, to: target)
    }
    lock.withLock { fraction = 1 }
    if !copy { discard() }
  }
  func discard() {
    remember("")
    let dir = staged
    draftQueue.async { try? FileManager.default.removeItem(at: dir) }
  }
}
