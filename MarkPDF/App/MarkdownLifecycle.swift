import AppKit
import UniformTypeIdentifiers

/// Save and close consult the live editor before releasing the tab. The window and
/// application delegates use the same gate as the tab close button.
extension WindowSession {
  func showSyncFailure() {
    let alert = NSAlert()
    alert.messageText = String(localized: "暂时无法读取编辑器内容。请等文档加载完成后重试。")
    alert.runModal()
  }

  func saveActiveDocument() {
    guard let store = tabStore.activeTextStore, !store.isLoading else { return }
    if tabStore.activeCSVStore != nil && store.currentFileURL == nil && store.trashedFileURL == nil { return }
    Task { @MainActor in
      guard await store.refreshFromKernel() else { return showSyncFailure() }
      if store.currentFileURL != nil {
        if await store.saveDocument() {return}
        if store.tableFile?.pages != nil {return}
      }
      _ = saveAs(store)
    }
  }

  private func saveAs(_ store: EditorStore) -> Bool {
    let panel = NSSavePanel()
    let ext = store.tableFile?.format ?? "md"
    panel.allowedContentTypes = [UTType(filenameExtension: ext) ?? .data]
    panel.nameFieldStringValue = String(localized: "未命名") + "." + ext
    panel.directoryURL = store.currentFileURL?.deletingLastPathComponent() ?? workspaceStore.root?.id
    guard panel.runModal() == .OK, let url = panel.url,
      let group = tabStore.groups.first(where: { $0.editorStores.values.contains { $0 === store } })
    else { return false }
    guard findEditorStore(for: url) == nil else {
      let alert = NSAlert()
      alert.messageText = String(localized: "该文件已在编辑器中打开，请使用其他文件名。")
      alert.runModal()
      return false
    }
    do {
      try store.adoptSavedFile(url)
      group.adopt(store, at: url)
      tabStore.onOpenFile?(url)
      workspaceStore.refresh()
      return true
    } catch {
      NSAlert(error: error).runModal()
      return false
    }
  }

  private func canClose(_ store: EditorStore) async -> Bool {
    guard await store.refreshFromKernel() else { showSyncFailure(); return false }
    if !store.hasUnsavedChanges { return true }
    if store.currentFileURL != nil, await store.saveDocument() { return true }
    let alert = NSAlert()
    alert.messageText = String(localized: "要保存对文档所做的更改吗？")
    alert.informativeText = store.lastError ?? String(localized: "如果不保存，这些更改将丢失。")
    alert.addButton(withTitle: String(localized: "另存为…"))
    alert.addButton(withTitle: String(localized: "取消")).keyEquivalent = "\u{1b}"
    alert.addButton(withTitle: String(localized: "不保存"))
    switch alert.runModal() {
    case .alertFirstButtonReturn: return saveAs(store)
    case .alertThirdButtonReturn: store.tableFile?.pages?.discard(); return true
    default: return false
    }
  }

  func close(_ tab: EditorTab, in group: TabGroup) {
    guard let store = group.editorStores[tab.id] else { return group.close(tab) }
    Task { @MainActor in
      guard await canClose(store),
        let current = group.tabs.first(where: { group.editorStores[$0.id] === store }) else { return }
      group.close(current, flush: false)
    }
  }

  func prepareMarkdownClose() async -> Bool {
    let editors = tabStore.groups.flatMap { group in group.tabs.compactMap { group.editorStores[$0.id] } }
    for editor in editors {
      if !(await canClose(editor)) { return false }
    }
    return true
  }
}

/// SwiftUI owns the window delegate. Forward all other messages to it.
@MainActor
final class MarkdownWindowGate: NSObject, NSWindowDelegate {
  weak var original: NSWindowDelegate?
  weak var session: WindowSession?
  private var checking = false
  private var confirmed = false

  func attach(_ window: NSWindow, session: WindowSession) {
    guard window.delegate !== self else { return }
    original = window.delegate
    self.session = session
    window.delegate = self
  }

  override func responds(to selector: Selector!) -> Bool {
    super.responds(to: selector) || original?.responds(to: selector) == true
  }

  override func forwardingTarget(for selector: Selector!) -> Any? { original }

  func windowShouldClose(_ sender: NSWindow) -> Bool {
    if confirmed || session?.coordinator?.isTerminating == true {
      confirmed = false
      return original?.windowShouldClose?(sender) ?? true
    }
    guard !checking, let session else { return false }
    checking = true
    Task { @MainActor in
      defer { checking = false }
      guard await session.prepareMarkdownClose() else { return }
      confirmed = true
      sender.performClose(nil)
    }
    return false
  }
}
