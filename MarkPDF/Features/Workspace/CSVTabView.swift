import AppKit
import SwiftUI
import UniformTypeIdentifiers
import WebKit

/// The grid belongs to its tab, so switching tabs preserves selection, undo and zoom.
/// File I/O and the close/save gates are shared with the Markdown editor.
@MainActor
final class CSVSession: NSObject, ObservableObject, ZoomTarget, WKNavigationDelegate {
  @Published private(set) var scale: CGFloat = 1
  @Published private(set) var rows = 0
  @Published private(set) var columns = 0
  @Published private(set) var format = "CSV"
  weak var owner: WindowSession?
  private weak var store: EditorStore?
  private var query: TableQuery?
  private let bridge = WebBridge()
  private var ready = false
  private var generation = -1
  private var session = UUID().uuidString
  @Published private(set) var editing = false
  private var theme = ""
  var claimFocus: (() -> Void)?
  private(set) lazy var web: WKWebView = makeGrid()

  init(store: EditorStore) { self.store = store }

  func zoomIn() { zoom(scale * 1.1) }
  func zoomOut() { zoom(scale / 1.1) }
  func resetZoom() { zoom(1) }

  func zoom(_ newScale: CGFloat, at point: CGPoint? = nil) {
    let target = min(3, max(0.5, newScale))
    guard target != scale else { return }
    scale = target
    var data: [String: Any] = ["scale": target]
    if let point { data["point"] = ["x": point.x, "y": point.y] }
    bridge.notify(.csvZoom, payload: data)
  }

  func command(_ action: String, text: String? = nil) {
    var data = ["action": action]
    if let text { data["text"] = text }
    bridge.notify(.csvCommand, payload: data)
  }

  func handle(_ event: NSEvent) -> NSEvent? {
    guard let window = web.window, event.window === window, !web.isHiddenOrHasHiddenAncestor,
      MarkdownImagePreview.overlay(in: window) == nil
    else { return event }
    if event.type == .magnify {
      let p = web.convert(event.locationInWindow, from: nil)
      guard web.bounds.contains(p) else { return event }
      claimFocus?()
      zoom(
        scale * (1 + event.magnification),
        at: CGPoint(x: p.x, y: web.isFlipped ? p.y : web.bounds.height - p.y))
      return nil
    }
    guard let responder = window.firstResponder as? NSView, responder.isDescendant(of: web),
      event.modifierFlags.contains(.command), !event.modifierFlags.contains(.option)
    else { return event }
    let key = event.charactersIgnoringModifiers?.lowercased()
    switch key {
    case "+", "=": zoomIn()
    case "-": zoomOut()
    case "0": resetZoom()
    default:
      guard !editing else { return event }
      switch key {
      case "f": command("find")
      case "a": command("all")
      case "c": command("copy")
      case "x": command("cut")
      case "v": command("paste", text: NSPasteboard.general.string(forType: .string))
      case "z": command(event.modifierFlags.contains(.shift) ? "redo" : "undo")
      default: return event
      }
    }
    return nil
  }

  func sync(dark: Bool) {
    let newTheme = dark ? "dark" : "light"
    if theme != newTheme {
      theme = newTheme
      if ready { bridge.notify(.setTheme, payload: ["theme": theme]) }
    }
    guard ready, let store, generation != store.loadGeneration else { return }
    generation = store.loadGeneration
    store.readLiveText = nil
    session = UUID().uuidString
    guard let file = store.tableFile, let url = store.currentFileURL ?? store.trashedFileURL else {
      return
    }
    query?.cancel()
    query = nil
    file.pages?.start()
    format = file.format.uppercased()
    let prefs = UserDefaults.standard.string(forKey: "table.view." + url.path) ?? "{}"
    bridge.notify(
      .setContent,
      payload: [
        "text": store.text, "session": session, "scale": scale, "prefs": prefs,
        "format": file.format,
        "encoding": file.encoding.rawValue, "uncertain": file.uncertain, "readonly": file.readonly,
        "paged": file.pages != nil, "size": file.stamp.length, "name": url.lastPathComponent,
      ])
  }

  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
    // Reload from the last snapshot confirmed by this tab. A stale, detached
    // reader must never block the close gate or save over a newer snapshot.
    ready = false
    generation = -1
    editing = false
    store?.readLiveText = nil
    webView.reload()
  }

  private func request(_ data: [String: Any], id: String) {
    guard let store, let file = store.tableFile, let url = store.currentFileURL else {
      return bridge.respond(id: id, payload: ["error": "找不到原文件"])
    }
    let respond: ([String: Any]) -> Void = { [weak self] result in
      self?.bridge.respond(id: id, payload: result)
    }
    func background(_ body: @escaping () throws -> [String: Any]) {
      DispatchQueue.global(qos: .userInitiated).async {
        let result: [String: Any]
        do { result = try body() } catch { result = ["error": error.localizedDescription] }
        DispatchQueue.main.async { respond(result) }
      }
    }
    let op = data["op"] as? String
    switch op {
    case "prefs":
      if let prefs = data["value"] as? String, prefs.utf8.count < 65536 {
        UserDefaults.standard.set(prefs, forKey: "table.view." + url.path)
      }
      respond([:])
    case "checkClean":
      respond(store.hasUnsavedChanges ? ["error": "请先保存，再调整读取设置"] : [:])
    case "preview":
      guard !file.binary, let codec = TableEncoding(rawValue: data["encoding"] as? String ?? "")
      else {
        return respond(["error": "未知字符编码"])
      }
      background {
        let h = try FileHandle(forReadingFrom: url)
        defer { try? h.close() }
        let sample = try h.read(upToCount: 8192) ?? Data()
        for trim in 0...(file.stamp.length > sample.count ? 3 : 0) {
          if let text = try? codec.decode(sample.dropLast(trim)) {
            return ["sample": String(text.prefix(600))]
          }
        }
        throw TableError.invalid("此编码无法无损读取文件")
      }
    case "encoding", "reload":
      guard !store.hasUnsavedChanges, !store.savingTable else {
        return respond(["error": "请先保存修改或导出副本。"])
      }
      let encoding = TableEncoding(rawValue: data["encoding"] as? String ?? "")
      respond([:])
      store.loadFile(url, encoding: encoding, reload: true)
    case "info":
      var status = file.pages?.info ?? [:]
      status["changed"] = !store.savingTable && file.checkExternal(url)
      respond(status)
    case "report", "reports":
      guard let owner else { return respond(["error": "未连接工作区"]) }
      do {
        respond(try TableReport.handle(data, source: url, owner: owner, file: file, store: store))
      } catch { respond(["error": error.localizedDescription]) }
    case "query":
      if data["action"] as? String == "start" {
        query?.cancel()
        do { query = try TableQuery() } catch {
          return respond(["error": error.localizedDescription])
        }
      }
      guard let query else { return respond(["error": "查询已结束"]) }
      if data["action"] as? String == "cancel" {
        query.cancel()
        self.query = nil
        return respond([:])
      }
      background { try query.request(data) }
    case "stage", "resolve":
      guard let pages = file.pages, let text = data["text"] as? String else {
        return respond(["error": "无法读取本地草稿"])
      }
      background { ["text": try op == "stage" ? pages.stage(text) : pages.resolve(text)] }
    case "page":
      guard let pages = file.pages, let index = data["index"] as? Int else {
        return respond(["error": "分页不可用"])
      }
      background { try pages.read(index) }
    case "cancel":
      file.pages?.cancel()
      respond([:])
    case "bytes":
      let start = data["start"] as? Int ?? -1
      let end = data["end"] as? Int ?? -1
      background { ["data": try file.readRange(url, start: start, end: end)] }
    case "export":
      let panel = NSSavePanel()
      let ext = data["ext"] as? String ?? "csv"
      guard TableFile.extensions.contains(ext) else { return respond(["error": "未知导出格式"]) }
      panel.nameFieldStringValue = url.deletingPathExtension().lastPathComponent + "-export." + ext
      panel.directoryURL = url.deletingLastPathComponent()
      panel.allowedContentTypes = [UTType(filenameExtension: ext) ?? .data]
      guard panel.runModal() == .OK, let target = panel.url else {
        return respond(["cancelled": true])
      }
      guard owner?.findEditorStore(for: target) == nil,
        target.resolvingSymlinksInPath() != url.resolvingSymlinksInPath(),
        (try? TableStamp(target))?.identity != file.stamp.identity
      else { return respond(["error": "请选择其他文件名"]) }
      let query = self.query
      background {
        if data["query"] as? Bool == true, let query {
          try query.export(to: target)
        } else if let value = data["snapshot"] as? String, let pages = file.pages {
          try pages.commit(value, to: target, copy: true, utf8: data["utf8"] as? Bool == true)
        } else if let raw = data["binary"] as? String, let bytes = Data(base64Encoded: raw) {
          try bytes.write(to: target, options: .atomic)
        } else if let text = data["text"] as? String {
          try Data(text.utf8).write(to: target, options: .atomic)
        } else {
          throw TableError.invalid("没有可导出的内容")
        }
        return ["ok": true]
      }
    default: respond(["error": "不支持此操作"])
    }
  }

  private func makeGrid() -> WKWebView {
    let config = WKWebViewConfiguration()
    config.websiteDataStore = .nonPersistent()
    let view = WKWebView(frame: .zero, configuration: config)
    view.setValue(false, forKey: "drawsBackground")
    view.navigationDelegate = self
    bridge.attach(to: view)
    bridge.on(.ready) { [weak self] _, _ in
      MainActor.assumeIsolated {
        guard let self else { return }
        self.ready = true
        self.bridge.notify(.setTheme, payload: ["theme": self.theme])
        self.sync(dark: self.theme == "dark")
      }
    }
    bridge.on(.tableRequest) { [weak self] data, id in
      MainActor.assumeIsolated {
        guard let self, let id, data["session"] as? String == self.session else { return }
        self.request(data, id: id)
      }
    }
    for type in [BridgeMessageType.contentChanged, .csvState, .csvCopy, .csvFocus] {
      bridge.on(type) { [weak self] payload, _ in
        MainActor.assumeIsolated {
          guard let self, let store = self.store, payload["session"] as? String == self.session
          else { return }
          switch type {
          case .contentChanged:
            if let text = payload["text"] as? String { store.contentDidChange(text) }
          case .csvState:
            let rows = payload["rows"] as? Int ?? 0
            let columns = payload["columns"] as? Int ?? 0
            if self.rows != rows { self.rows = rows }
            if self.columns != columns { self.columns = columns }
            let editing = payload["editing"] as? Bool ?? false
            if self.editing != editing { self.editing = editing }
            guard rows > 0, columns > 0, store.readLiveText == nil else { return }
            store.readLiveText = { [weak self] done in
              guard let self else { return done(nil) }
              self.bridge.request(.getContent) { [weak self] response in
                guard let self, case .success(let data) = response,
                  data["session"] as? String == self.session
                else { return done(nil) }
                done(data["text"] as? String)
              }
            }
          case .csvCopy:
            guard let text = payload["text"] as? String else { return }
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(text, forType: .string)
          case .csvFocus: self.claimFocus?()
          default: break
          }
        }
      }
    }
    if let page = Bundle.main.url(forResource: "sheet", withExtension: "html", subdirectory: "dist")
    {
      var parts = URLComponents(url: page, resolvingAgainstBaseURL: false)
      parts?.query = "lang=\(SettingsStore.launchWebLocale)"
      view.loadFileURL(parts?.url ?? page, allowingReadAccessTo: page.deletingLastPathComponent())
    }
    return view
  }
}

struct CSVTabView: View {
  @EnvironmentObject private var owner: WindowSession
  @ObservedObject var store: EditorStore
  var fileURL: URL? = nil
  let activate: () -> Void
  var body: some View {
    if store.isLoading {
      ProgressView()
    } else if store.currentFileURL == nil && store.trashedFileURL == nil {
      VStack(spacing: 12) {
        Image(systemName: "tablecells").font(.largeTitle)
        Text(store.lastError ?? String(localized: "无法读取数据表，请检查文件编码。"))
          .multilineTextAlignment(.center).foregroundStyle(.secondary)
        if let fileURL {
          Button("重新读取") { store.loadFile(fileURL) }
          if ["csv", "tsv", "txt", "json", "jsonl", "ndjson"].contains(
            fileURL.pathExtension.lowercased())
          {
            Menu("指定文件编码") {
              ForEach(TableEncoding.allCases, id: \.rawValue) { codec in
                Button(codec.rawValue) { store.loadFile(fileURL, encoding: codec) }
              }
            }.fixedSize()
          }
        }
      }.padding().frame(maxWidth: .infinity, maxHeight: .infinity)
    } else {
      VStack(spacing: 0) {
        if let error = store.lastError, store.hasUnsavedChanges {
          Text(error).font(.callout).foregroundStyle(.orange).padding(8)
        }
        CSVGridView(session: store.csvSession, activate: activate)
          .onAppear { store.csvSession.owner = owner }

      }
    }
  }
}

private struct CSVGridView: NSViewRepresentable {
  let session: CSVSession
  let activate: () -> Void
  @Environment(\.colorScheme) private var scheme

  final class Coordinator {
    var monitor: Any?
    weak var session: CSVSession?
  }
  func makeCoordinator() -> Coordinator { Coordinator() }
  func makeNSView(context: Context) -> WKWebView {
    context.coordinator.session = session
    context.coordinator.monitor = NSEvent.addLocalMonitorForEvents(matching: [.magnify, .keyDown]) {
      [weak session] event in
      guard let session else { return event }
      return session.handle(event)
    }
    return session.web
  }
  func updateNSView(_ view: WKWebView, context: Context) {
    session.claimFocus = activate
    session.sync(dark: scheme == .dark)
  }
  static func dismantleNSView(_ view: WKWebView, coordinator: Coordinator) {
    if let monitor = coordinator.monitor { NSEvent.removeMonitor(monitor) }
    coordinator.session?.command("commit")
    coordinator.session?.claimFocus = nil
  }
}
