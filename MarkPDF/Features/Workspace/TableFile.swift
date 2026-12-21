import CoreFoundation
import Foundation

enum TableError: LocalizedError {
  case invalid(String)
  var errorDescription: String? {
    if case .invalid(let message) = self { return message }
    return nil
  }
  static let conflict = TableError.invalid("源文件已变化或仍在采集。已保留修改，请另存副本。")
}

enum TableEncoding: String, CaseIterable {
  case utf8 = "UTF-8"
  case little = "UTF-16 LE"
  case big = "UTF-16 BE"
  case gbk = "GBK"
  case gb18030 = "GB18030"
  case big5 = "Big5"
  case sjis = "Shift-JIS"
  case western = "Windows-1252"
  var encoding: String.Encoding {
    switch self {
    case .utf8: return .utf8
    case .little: return .utf16LittleEndian
    case .big: return .utf16BigEndian
    default:
      let name = self == .sjis ? "shift_jis" : rawValue
      return .init(
        rawValue: CFStringConvertEncodingToNSStringEncoding(
          CFStringConvertIANACharSetNameToEncoding(name as CFString)))
    }
  }
  var unit: Int { self == .little || self == .big ? 2 : 1 }

  func decode(_ data: Data) throws -> String {
    let text: String?
    if self == .utf8 {
      text = String(validating: data, as: UTF8.self)
    } else {
      text = String(data: data, encoding: encoding)
    }
    // Reversible decoding prevents lossy replacement characters on save.
    guard let text, !text.contains("\0"), self == .utf8 || text.data(using: encoding) == data else {
      throw TableError.invalid("不能按 \(rawValue) 无损读取，请检查文件和字符编码。")
    }
    return text
  }

  func encode(_ text: String) throws -> Data {
    guard let data = text.data(using: encoding, allowLossyConversion: false),
      (try? decode(data))?.utf8.elementsEqual(text.utf8) == true
    else {
      throw TableError.invalid("新增内容无法用 \(rawValue) 保存。原件未改动，请导出 UTF-8 副本。")
    }
    return data
  }

  static func detect(_ data: Data, partial: Bool = false) throws -> (TableEncoding, Bool) {
    if data.starts(with: [0xff, 0xfe]) { return (.little, false) }
    if data.starts(with: [0xfe, 0xff]) { return (.big, false) }
    if data.starts(with: [0xef, 0xbb, 0xbf]) { return (.utf8, false) }
    let sample = Data(data.prefix(65536))
    let trim = partial || data.count > sample.count
    func matches(_ format: TableEncoding) -> Bool {
      for drop in 0...(trim ? 3 : 0) where drop < sample.count || sample.isEmpty {
        if (try? format.decode(sample.dropLast(drop))) != nil { return true }
      }
      return false
    }
    if sample.contains(0) {
      let zeros = sample.enumerated().filter { $0.element == 0 }
      if sample.count >= 6 && zeros.count > 1 {
        let likely: TableEncoding =
          zeros.filter { $0.offset % 2 == 0 }.count * 2 > zeros.count ? .big : .little
        if matches(likely) { return (likely, true) }
      }
      throw CocoaError(.fileReadInapplicableStringEncoding)
    }
    if matches(.utf8), partial || (try? TableEncoding.utf8.decode(data)) != nil {
      return (.utf8, false)
    }
    // Legacy CJK encodings overlap. A round trip is necessary, not proof of intent.
    for candidate in [TableEncoding.gbk, .gb18030, .big5, .sjis, .western] where matches(candidate)
    {
      if partial || (try? candidate.decode(data)) != nil { return (candidate, true) }
    }
    throw CocoaError(.fileReadInapplicableStringEncoding)
  }
}

struct TableStamp: Equatable, Codable {
  let identity: UInt64
  let length: UInt64
  let modified: Date
  init(_ url: URL) throws {
    let attrs = try FileManager.default.attributesOfItem(atPath: url.path)
    guard let identity = attrs[.systemFileNumber] as? NSNumber,
      let size = attrs[.size] as? NSNumber,
      let modified = attrs[.modificationDate] as? Date
    else { throw TableError.conflict }
    self.identity = identity.uint64Value
    length = size.uint64Value
    self.modified = modified
  }
}

/// Binary books are never decoded as text. For a paged table the editor
/// snapshot is a journal of changed pages, not a copy of the original data.
final class TableFile {
  static let extensions: Set<String> = [
    "csv", "tsv", "txt", "json", "jsonl", "ndjson", "xlsx", "xls", "xlsm", "ods", "parquet",
  ]
  static func accepts(_ url: URL) -> Bool { extensions.contains(url.pathExtension.lowercased()) }
  let format: String
  let binary: Bool
  let encoding: TableEncoding
  let uncertain: Bool
  let pages: TablePages?
  let initial: String
  private var bytes: Data
  private let versionLock = NSLock()
  private var versionOnDisk: TableStamp
  private var protecting = false
  var stamp: TableStamp { versionLock.withLock { versionOnDisk } }
  var protected: Bool { versionLock.withLock { protecting } }
  func protect() { versionLock.withLock { protecting = true } }

  // After an observed append, even a manual refresh must not silently unprotect
  // an active log just because the producer happens to pause.
  func checkExternal(_ url: URL) -> Bool {
    versionLock.withLock {
      if (try? TableStamp(url)) != versionOnDisk { protecting = true }
      return protecting
    }
  }
  var readonly: Bool {
    ["xls", "xlsm", "parquet"].contains(format) || stamp.length > 5_000_000_000
  }
  init(_ url: URL, override: TableEncoding? = nil, pageThreshold: UInt64 = 12_000_000) throws {
    format = url.pathExtension.lowercased()
    binary = ["xlsx", "xls", "xlsm", "ods", "parquet"].contains(format)
    let version = try TableStamp(url)
    versionOnDisk = version
    let large =
      version.length > pageThreshold && ["csv", "tsv", "txt", "jsonl", "ndjson"].contains(format)
    guard version.length <= 20_000_000_000,
      large || format == "parquet" || version.length <= 96_000_000
    else {
      throw TableError.invalid("文件超过当前格式可安全打开的大小。大型逐行数据请使用 CSV 或 JSONL。")
    }
    if large || format == "parquet" {
      let handle = try FileHandle(forReadingFrom: url)
      defer { try? handle.close() }
      bytes = try handle.read(upToCount: 65536) ?? Data()
    } else {
      bytes = try Data(contentsOf: url)
    }
    guard version == (try TableStamp(url)) else { throw TableError.conflict }
    if binary {
      encoding = .utf8
      uncertain = false
      initial = format == "parquet" ? "" : bytes.base64EncodedString()
      pages = nil
    } else {
      if let override {
        encoding = override
        uncertain = false
      } else {
        (encoding, uncertain) = try TableEncoding.detect(bytes, partial: large)
      }
      if large {
        pages = TablePages(url: url, stamp: version, encoding: encoding, format: format)
        initial = ""
      } else {
        pages = nil
        initial = try encoding.decode(bytes)
      }
    }
  }

  deinit { pages?.cancel() }

  func readRange(_ url: URL, start: Int, end: Int) throws -> String {
    guard format == "parquet", start >= 0, end >= start, end - start <= 8 * 1024 * 1024,
      end <= stamp.length, try TableStamp(url) == stamp
    else { throw TableError.conflict }
    let h = try FileHandle(forReadingFrom: url)
    defer { try? h.close() }
    try h.seek(toOffset: UInt64(start))
    let data = try h.read(upToCount: end - start) ?? Data()
    guard data.count == end - start else { throw TableError.conflict }
    return data.base64EncodedString()
  }

  func output(_ snapshot: String) throws -> Data {
    if binary {
      guard !readonly, let data = Data(base64Encoded: snapshot),
        data.starts(with: [0x50, 0x4b, 3, 4])
      else {
        throw TableError.invalid("工作簿无法安全保存，请导出数据副本。")
      }
      return data
    }
    return try encoding.encode(snapshot)
  }

  func write(_ snapshot: String, to url: URL, copy: Bool = false) throws {
    if readonly { throw TableError.invalid("只读文件，请使用导出功能。") }
    if !copy, checkExternal(url) { throw TableError.conflict }
    if copy, (try? TableStamp(url))?.identity == stamp.identity { throw TableError.conflict }
    if let pages {
      try pages.commit(snapshot, to: url, copy: copy)
    } else {
      let data = try output(snapshot)
      if !copy {
        guard try Data(contentsOf: url) == bytes, try TableStamp(url) == stamp else {
          throw TableError.conflict
        }
      }
      try versionLock.withLock {
        guard copy || (!protecting && (try? TableStamp(url)) == versionOnDisk) else {
          throw TableError.conflict
        }
        try data.write(to: url, options: .atomic)
        versionOnDisk = try TableStamp(url)
        bytes = data
        protecting = false
      }
      return
    }
    try versionLock.withLock {
      versionOnDisk = try TableStamp(url)
      protecting = false
    }
  }
}
