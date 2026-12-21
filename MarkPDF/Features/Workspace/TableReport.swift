import AppKit
import UniformTypeIdentifiers

/// A report stays portable. Paths in metadata are relative to the workspace.
/// Untrusted metadata cannot choose a write destination outside that workspace.
struct TableReport: Codable {
  var id: UUID
  var source: String
  var report: String
  var stamp: TableStamp
  var created: Date
  var configuration: String
  var block: String

  static func relative(_ file: URL, root: URL) throws -> String {
    let base = root.standardizedFileURL.resolvingSymlinksInPath().path + "/"
    let path = file.standardizedFileURL.resolvingSymlinksInPath().path
    guard path.hasPrefix(base) else { throw TableError.invalid("请选择同一工作区中的文件。") }
    return String(path.dropFirst(base.count))
  }
  static func directory(_ root: URL) -> URL {
    root.appendingPathComponent(".markpdf/reports", isDirectory: true)
  }
  static func entries(_ root: URL) -> [TableReport] {
    let dir = directory(root)
    guard (try? relative(dir, root: root)) != nil,
      let files = try? FileManager.default.contentsOfDirectory(
        at: dir, includingPropertiesForKeys: nil)
    else { return [] }
    return files.compactMap { url in
      guard url.pathExtension == "json", (try? relative(url, root: root)) != nil,
        let size = try? TableStamp(url).length, size < 8_000_000,
        let data = try? Data(contentsOf: url),
        let item = try? JSONDecoder().decode(TableReport.self, from: data),
        item.id.uuidString == url.deletingPathExtension().lastPathComponent
      else { return nil }
      return item
    }.sorted { $0.created > $1.created }
  }
  static func stale(_ url: URL, root: URL) -> [String] {
    guard let path = try? relative(url, root: root) else { return [] }
    return entries(root).compactMap { record in
      guard record.report == path else { return nil }
      let source = root.appendingPathComponent(record.source)
      guard (try? relative(source, root: root)) == record.source,
        (try? TableStamp(source)) == record.stamp
      else { return record.source }
      return nil
    }
  }

  func replacing(in source: String, with updated: String, allowEdited: Bool = false) throws
    -> String
  {
    let a = "<!-- markpdf:\(id.uuidString) -->"
    let b = "<!-- /markpdf:\(id.uuidString) -->"
    guard source.components(separatedBy: a).count == 2,
      source.components(separatedBy: b).count == 2,
      let start = source.range(of: a), let end = source.range(of: b),
      start.upperBound <= end.lowerBound
    else {
      throw TableError.invalid("原快照已移除或重复，无法安全刷新。")
    }
    let segment = start.lowerBound..<end.upperBound
    guard allowEdited || source[segment] == block else {
      throw TableError.invalid("报告内容已手动修改，保留原快照。")
    }
    return source.replacingCharacters(in: segment, with: updated)
  }

  @MainActor static func handle(
    _ data: [String: Any], source: URL, owner: WindowSession,
    file: TableFile, store: EditorStore
  ) throws -> [String: Any] {
    let root = owner.workspaceStore.root?.id ?? source.deletingLastPathComponent()
    let path = try relative(source, root: root)
    let entries = entries(root)
    if data["op"] as? String == "reports" {
      return [
        "entries": entries.filter {
          $0.source == path
            || !FileManager.default.fileExists(atPath: root.appendingPathComponent($0.source).path)
        }.map {
          [
            "id": $0.id.uuidString, "report": $0.report, "configuration": $0.configuration,
            "changed": file.stamp != $0.stamp,
            "missing": $0.source != path, "date": $0.created.formatted(),
          ] as [String: Any]
        }
      ]
    }
    guard !store.hasUnsavedChanges, !store.savingTable, try TableStamp(source) == file.stamp else {
      throw TableError.invalid("请先保存或刷新数据源，再生成报告。")
    }
    guard let config = data["configuration"] as? String, config.utf8.count < 100000 else {
      throw TableError.invalid("快照参数无效")
    }
    let requested = data["id"] as? String
    let previous = entries.first { $0.id.uuidString == requested }
    let target: URL
    if let previous {
      target = root.appendingPathComponent(previous.report)
      guard try relative(target, root: root) == previous.report else { throw TableError.conflict }
    } else {
      guard requested == nil else { throw TableError.invalid("找不到原快照") }
      let panel = NSOpenPanel()
      panel.directoryURL = root
      panel.title = "选择要插入快照的 Markdown 报告"
      panel.prompt = "插入到文末"
      panel.allowedContentTypes = ["md", "markdown", "mdown", "mkd"].compactMap {
        UTType(filenameExtension: $0)
      }
      guard panel.runModal() == .OK, let url = panel.url else { return ["cancelled": true] }
      target = url
    }
    let report = try relative(target, root: root)
    guard FileNode.kind(for: target, isDirectory: false) == .markdown else {
      throw TableError.invalid("请选择 Markdown 报告")
    }
    let raw = try String(contentsOf: target, encoding: .utf8)
    let editor = owner.findEditorStore(for: target)
    guard editor?.isLoading != true, editor?.hasUnsavedChanges != true,
      editor == nil || editor?.text == EditorStore.normalized(raw)
    else { throw TableError.invalid("报告有未保存或外部修改，请先保存或重开报告。") }
    let id = previous?.id ?? UUID()
    let content: String
    var image: URL?
    var imageData: Data?
    if let base64 = data["png"] as? String, let bytes = Data(base64Encoded: base64),
      bytes.starts(with: [137, 80, 78, 71, 13, 10, 26, 10])
    {
      let name = "markpdf-\(id.uuidString)-\(UUID().uuidString).png"
      let url = target.deletingLastPathComponent().appendingPathComponent("assets/" + name)
      _ = try relative(url, root: root)
      image = url
      imageData = bytes
      content = "![数据图表](assets/\(name))"
    } else if let table = data["markdown"] as? String, table.hasPrefix("| "),
      table.utf8.count < 2_000_000
    {
      content = table
    } else {
      throw TableError.invalid("请选择较小的表格范围或有效图表")
    }
    let block =
      "<!-- markpdf:\(id.uuidString) -->\n" + content + "\n<!-- /markpdf:\(id.uuidString) -->"
    let text = EditorStore.normalized(raw)
    let next: String
    if let previous {
      let confirm = NSAlert()
      confirm.messageText = "刷新「\(target.lastPathComponent)」中的这份快照？"
      let edited = !text.contains(previous.block)
      let before =
        text.components(separatedBy: "<!-- markpdf:\(id.uuidString) -->").last?
        .components(separatedBy: "<!-- /markpdf:\(id.uuidString) -->").first ?? ""
      confirm.informativeText =
        (previous.source == path ? "" : "将数据源重新关联到 \(path)\n") + (edited ? "检测到手动修改。\n" : "")
        + "当前内容\n" + String(before.prefix(350)) + "\n更新后\n" + String(content.prefix(350))
      confirm.addButton(withTitle: "取消")
      confirm.addButton(withTitle: "刷新此快照")
      guard confirm.runModal() == .alertSecondButtonReturn else { return ["cancelled": true] }
      next = try previous.replacing(in: text, with: block, allowEdited: true)
    } else {
      next = text + "\n\n" + block + "\n"
    }
    let record = TableReport(
      id: id, source: path, report: report, stamp: file.stamp, created: Date(),
      configuration: config, block: block)
    let dir = directory(root)
    _ = try relative(dir, root: root)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    let meta = dir.appendingPathComponent(id.uuidString + ".json")
    let old = try? Data(contentsOf: meta)
    guard try String(contentsOf: target, encoding: .utf8) == raw,
      try TableStamp(source) == file.stamp,
      editor?.hasUnsavedChanges != true
    else { throw TableError.conflict }
    if let image, let imageData {
      try FileManager.default.createDirectory(
        at: image.deletingLastPathComponent(), withIntermediateDirectories: true)
      try imageData.write(to: image, options: .withoutOverwriting)
    }
    do {
      try JSONEncoder().encode(record).write(to: meta, options: .atomic)
      let eol = raw.contains("\r\n") ? "\r\n" : (raw.contains("\r") ? "\r" : "\n")
      try Data(next.replacingOccurrences(of: "\n", with: eol).utf8).write(
        to: target, options: .atomic)
    } catch {
      if let old {
        try? old.write(to: meta, options: .atomic)
      } else {
        try? FileManager.default.removeItem(at: meta)
      }
      if let image { try? FileManager.default.removeItem(at: image) }
      throw error
    }
    editor?.loadFile(target, reload: true)
    owner.workspaceStore.refresh()
    return ["ok": true]
  }
}
