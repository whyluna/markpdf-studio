import Foundation
import SQLite3

/// One private, file-backed result per grid. All values are bound parameters.
/// SQLite removes this temporary database when the session is released.
final class TableQuery {
  private var db: OpaquePointer?
  private let queue = DispatchQueue(label: "markpdf.query", qos: .userInitiated)
  private let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
  private var sorted = false
  private var count = 0
  private var names = [String]()
  private var keys = [String]()
  private var size = 0
  private var ready = false
  private var numeric = false
  private let lock = NSLock()
  private var cancelled = false
  private var stopped: Bool { lock.withLock { cancelled } }

  init() throws {
    guard sqlite3_open("", &db) == SQLITE_OK else { throw TableError.invalid("无法创建临时查询文件") }
    try execute("PRAGMA temp_store=FILE")
    try execute("PRAGMA cache_size=-24576")
    try execute("PRAGMA synchronous=OFF")
    try execute("PRAGMA journal_mode=OFF")
  }
  deinit { sqlite3_close(db) }
  func cancel() {
    lock.withLock { cancelled = true }
    sqlite3_interrupt(db)
  }

  private func execute(
    _ sql: String, input: String? = nil, each: ((OpaquePointer) throws -> Void)? = nil
  ) throws {
    guard !stopped else { throw CancellationError() }
    var statement: OpaquePointer?
    guard sqlite3_prepare_v2(db, sql, -1, &statement, nil) == SQLITE_OK, let statement else {
      throw error
    }
    defer { sqlite3_finalize(statement) }
    if let input {
      guard sqlite3_bind_text(statement, 1, input, -1, transient) == SQLITE_OK else { throw error }
    }
    while true {
      let code = sqlite3_step(statement)
      if code == SQLITE_DONE { return }
      guard code == SQLITE_ROW else { throw error }
      try each?(statement)
    }
  }
  private var error: Error {
    TableError.invalid("查询未完成。" + String(cString: sqlite3_errmsg(db)))
  }
  func request(_ data: [String: Any]) throws -> [String: Any] {
    try queue.sync {
      switch data["action"] as? String {
      case "start":
        names = data["names"] as? [String] ?? []
        numeric = data["numeric"] as? Bool ?? false
        keys = (data["sort"] as? [[String: Any]] ?? []).prefix(32).enumerated().map { i, rule in
          let order = (rule["desc"] as? Bool == true) ? "DESC" : "ASC"
          return "json_extract(data,'$[1][\(i)]') COLLATE NOCASE \(order)"
        }
        try execute(
          numeric ? "CREATE TABLE records (data REAL)" : "CREATE TABLE records (data TEXT)")
        try execute("BEGIN")
      case "add":
        guard let input = data["rows"] as? String, !ready else { throw TableError.conflict }
        try execute("INSERT INTO records(data) SELECT value FROM json_each(?)", input: input)
        count += Int(sqlite3_changes(db))
        size += input.utf8.count
      case "finish":
        try execute("COMMIT")
        if !keys.isEmpty {
          try execute(
            "CREATE TABLE sorted AS SELECT data FROM records ORDER BY "
              + keys.joined(separator: ",") + ", rowid")
          sorted = true
          try execute("DROP TABLE records")
        }
        ready = true
        let pageSize = min(4096, max(1, 524288 / max(1, size / max(1, count))))
        return [
          "rows": count, "perPage": pageSize, "pages": max(1, (count + pageSize - 1) / pageSize),
        ]
      case "page":
        guard ready, !numeric, let start = data["start"] as? Int, let n = data["n"] as? Int,
          start >= 0, start <= count, n > 0, n <= 4096
        else { throw TableError.conflict }
        var rows = [String]()
        let table = sorted ? "sorted" : "records"
        try execute(
          "SELECT json_extract(data,'$[0]') FROM \(table) WHERE rowid>\(start) AND rowid<=\(start+n) ORDER BY rowid"
        ) {
          rows.append(String(cString: sqlite3_column_text($0, 0)))
        }
        return ["rows": "[" + rows.joined(separator: ",") + "]"]
      case "percentiles":
        guard ready, numeric, count > 0 else { return [:] }
        try execute("CREATE TABLE quantiles AS SELECT data FROM records ORDER BY data")
        var result: [String: Any] = [:]
        for p in [95, 99] {
          let q = Double(p) / 100
          let rank = data["method"] as? String == "rank"
          let i = rank ? ceil(Double(count) * q) - 1 : Double(count - 1) * q
          var pair = [Double]()
          try execute(
            "SELECT data FROM quantiles WHERE rowid BETWEEN \(Int(i)+1) AND \(Int(i)+2) ORDER BY rowid"
          ) {
            pair.append(sqlite3_column_double($0, 0))
          }
          if let a = pair.first, let b = pair.last {
            result["p\(p)"] = a + (b - a) * (i - floor(i))
          }
        }
        return result
      default: throw TableError.invalid("查询已过期")
      }
      return [:]
    }
  }

  func export(to target: URL) throws {
    try queue.sync {
      guard ready, !numeric else { throw TableError.invalid("请先完成查询") }
      let dir = target.deletingLastPathComponent()
      let temp = dir.appendingPathComponent(".markpdf-" + UUID().uuidString)
      guard FileManager.default.createFile(atPath: temp.path, contents: nil) else {
        throw CocoaError(.fileWriteNoPermission)
      }
      defer { try? FileManager.default.removeItem(at: temp) }
      let handle = try FileHandle(forWritingTo: temp)
      defer { try? handle.close() }
      var buffer = Data()
      func append(_ fields: [String]) throws {
        let line =
          fields.map { str in
            str.contains(where: { $0 == "," || $0 == "\"" || $0.isNewline })
              ? "\"" + str.replacingOccurrences(of: "\"", with: "\"\"") + "\"" : str
          }.joined(separator: ",") + "\r\n"
        buffer.append(contentsOf: line.utf8)
        if buffer.count >= 524288 {
          try handle.write(contentsOf: buffer)
          buffer.removeAll(keepingCapacity: true)
        }
      }
      if !names.isEmpty { try append(names) }
      let table = sorted ? "sorted" : "records"
      let decoder = JSONDecoder()
      try execute("SELECT json_extract(data,'$[0]') FROM \(table) ORDER BY rowid") { statement in
        guard !self.stopped, let p = sqlite3_column_text(statement, 0) else {
          throw CancellationError()
        }
        try append(
          decoder.decode(
            [String].self, from: Data(bytes: p, count: Int(sqlite3_column_bytes(statement, 0)))))
      }
      try handle.write(contentsOf: buffer)
      try handle.synchronize()
      guard !stopped else { throw CancellationError() }
      if FileManager.default.fileExists(atPath: target.path) {
        _ = try FileManager.default.replaceItemAt(target, withItemAt: temp)
      } else {
        try FileManager.default.moveItem(at: temp, to: target)
      }
    }
  }
}
