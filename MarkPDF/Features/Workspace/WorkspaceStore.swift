import AppKit
import Foundation
import os

/// 工作区状态（FR-1.1）：根文件夹、文件树扫描、当前选中节点。
/// 左右边栏宽度/显隐见 PanelLayoutStore（拖拽 60Hz 状态，须与重内容隔离）。
/// 沙盒授权来自 NSOpenPanel 的用户选择（entitlements: files.user-selected.read-write）。
/// 与 EditorStore 一致：主线程使用（开发规范 §3.2）。
final class WorkspaceStore: ObservableObject {

  /// 已打开的工作区根节点（nil = 尚未打开）
  @Published private(set) var root: FileNode? {
    didSet {
      onStateChange?()
      notifyMarkdownFilesChangeIfNeeded()
    }
  }
  /// A remembered path is a hint for the open panel, never permission to read its files.
  @Published var folderToReauthorize: URL?
  /// 文件树当前选中节点（ContentView 据此分发中间栏内容）
  @Published var selection: FileNode?
  /// 正在扫描（大文件夹时供 UI 显示进度）
  @Published private(set) var isLoading = false
  /// 最近一次文件操作错误（视图据此弹 alert）
  @Published var lastError: String?
  /// 快速打开面板（FR-6.1 ⌘P）是否展示
  @Published var isQuickOpenPresented = false
  /// 全文搜索面板（FR-6.2 ⌘⇧F）是否展示
  @Published var isFullTextSearchPresented = false
  /// 命令面板（FR-6.3 ⌘O）是否展示
  @Published var isCommandPalettePresented = false
  /// AI 助手面板显隐（FR-AI.2 替代式单栏）；随工作区持久（经 onStateChange 入快照）
  @Published var isAIAssistantPresented = false {
    didSet { onStateChange?() }
  }
  /// 折叠的文件夹（FR-1.1 树展开态；默认全部展开，点击文件夹行切换，重扫后按 URL 保留）
  @Published var collapsedFolders: Set<URL> = [] {
    didSet { onStateChange?() }
  }
  /// 工作区状态变化回调（FR-1.6 快照保存；根节点切换与折叠态变化时触发）
  var onStateChange: (() -> Void)?
  /// md 文件集合（路径集合）变化回调（FR-5.4 反链重扫分流）：
  /// 仅重扫后 md 集合实际变化时触发——自动保存引发的例行重扫、collapsedFolders 等
  /// 纯 UI 态变化都不触发，避免每次保存全量重读所有 md。
  var onMarkdownFilesChange: (() -> Void)?
  /// 文件被重命名/移动回调（FR-1.2 联动：由 App 接线到 TabStore.fileDidMove）。
  /// 在 WorkspaceStore 成功路径统一触发（含撤销/重做链），
  /// 避免撤销绕过视图层导致标签仍指向旧路径、自动保存重建出分叉文件。
  var onFileMoved: ((URL, URL) -> Void)?
  /// 文件/文件夹被移入废纸篓回调（撤销「新建」等 Store 内路径触发；含文件夹后代）。
  /// 视图层的删除菜单自行联动 TabStore.fileWasTrashed，不经过此钩（防重复通知）
  var onFileTrashed: ((URL) -> Void)?

  /// 点击文件夹行：切换展开/收起
  func toggleFolderCollapsed(_ url: URL) {
    if collapsedFolders.contains(url) {
      collapsedFolders.remove(url)
    } else {
      collapsedFolders.insert(url)
    }
  }

  /// 文件操作服务（FR-1.2；可注入 mock 测试）
  private let ops: FileOperations
  /// 目录监听服务（FR-1.3）：外部变更时自动重扫
  private let watcher: FileWatcher
  /// 递归深度上限，防御符号链接环 / 异常目录
  private static let maxDepth = 12
  /// 跳过的大型依赖/版本控制目录（FR-1.1 性能：node_modules 动辄上万文件，
  /// 全量扫描 + 全文/反向链接扫描会卡死——真机踩坑）。
  /// 名单与 FSEvents 事件过滤共用 WorkspaceExcludedDirectories（勿另写一份）。
  private static let excludedDirectoryNames = WorkspaceExcludedDirectories.names
  /// 上次扫描出的 md 文件路径集合（onMarkdownFilesChange 对比用）
  private var lastMarkdownPaths: Set<String> = []
  private var scanTask: Task<Void, Never>?

  init(ops: FileOperations = LiveFileOperations(), watcher: FileWatcher = LiveFileWatcher()) {
    self.ops = ops
    self.watcher = watcher
  }

  /// 打开文件夹的拦截钩子（App 层接线为「切换工作区并恢复该工作区标签现场」；未接线则直接打开）
  var onOpenFolder: ((URL) -> Void)?

  /// 弹出系统面板选择工作区文件夹
  func openFolderPanel() {
    let panel = NSOpenPanel()
    panel.title = String(localized: "选择工作区文件夹")
    panel.message = String(localized: "选择包含 Markdown / PDF 的文件夹，作为工作区打开")
    panel.prompt = String(localized: "打开")
    if let folderToReauthorize { panel.directoryURL = folderToReauthorize }
    panel.canChooseDirectories = true
    panel.canChooseFiles = false
    panel.allowsMultipleSelection = false
    panel.canCreateDirectories = false
    guard panel.runModal() == .OK, let url = panel.url else { return }
    if let onOpenFolder { onOpenFolder(url) } else { openFolder(url) }
  }

  /// 打开文件夹并后台扫描（避免大目录卡住 UI）；同时启动外部变更监听（FR-1.3）
  func openFolder(_ url: URL) {
    folderToReauthorize = nil
    scanTask?.cancel()
    selection = nil
    isLoading = true
    Logger.workspace.info("打开工作区: \(url.path, privacy: .public)")
    scan(url, showLoading: true)
    watcher.startWatching(url: url) { [weak self] in
      self?.refresh()
    }
  }

  func stopScanning() {
    scanTask?.cancel()
    scanTask = nil
    watcher.stopWatching()
  }

  /// 重扫当前工作区（文件操作 / 外部变更后调用）；默认保留选中，可指定改选新 URL。
  /// 静默执行（不闪 loading），扫描完成即更新。
  func refresh(selecting selectURL: URL? = nil) {
    guard let root else { return }
    let keepURL = selectURL ?? selection?.id
    scanTask?.cancel()
    scan(root.id) { [weak self] in
      guard let keepURL, let tree = self?.root else { return }
      self?.selection = tree.find(keepURL)
    }
  }

  /// 按 URL 查找当前树中的节点（拖拽落点解析）
  func node(for url: URL) -> FileNode? {
    root?.find(url)
  }

  /// 扁平化文件列表（FR-6.1 快速打开候选；仅文件，深度优先）
  var allFiles: [FileNode] {
    guard let root else { return [] }
    var result: [FileNode] = []
    func walk(_ node: FileNode) {
      if node.isFolder {
        node.children?.forEach(walk)
      } else {
        result.append(node)
      }
    }
    walk(root)
    return result
  }

  /// 重扫完成后对比前后 md 路径集合，变化才触发 onMarkdownFilesChange（反链重扫分流）
  private func notifyMarkdownFilesChangeIfNeeded() {
    let paths = Set(allFiles.filter { $0.kind == .markdown }.map(\.id.path))
    guard paths != lastMarkdownPaths else { return }
    lastMarkdownPaths = paths
    onMarkdownFilesChange?()
  }

  // MARK: - 文件操作（FR-1.2）

  /// 新建 Markdown 文件（唯一默认名，随后由视图进入行内命名）；返回新文件 URL
  @discardableResult
  func createMarkdown(in folder: URL, undo: UndoManager?) -> URL? {
    let url = ops.uniqueFileURL(in: folder, baseName: String(localized: "未命名"), ext: "md")
    do {
      try ops.createFile(at: url)
      refresh(selecting: url)
      registerCreateUndo(url, isFolder: false, undo: undo)
      return url
    } catch {
      lastError = error.localizedDescription
      return nil
    }
  }

  /// 带内容新建 Markdown（FR-AI.2 动作④「存为新笔记」）；返回新文件 URL
  @discardableResult
  func createMarkdown(in folder: URL, content: String, baseName: String, undo: UndoManager?) -> URL? {
    let url = ops.uniqueFileURL(in: folder, baseName: baseName, ext: "md")
    do {
      // 原子写入（开发规范 §10）
      try content.write(to: url, atomically: true, encoding: .utf8)
      refresh(selecting: url)
      registerCreateUndo(url, isFolder: false, undo: undo)
      return url
    } catch {
      lastError = error.localizedDescription
      return nil
    }
  }

  /// 新建文件夹（唯一默认名）；返回新文件夹 URL
  @discardableResult
  func createFolder(in folder: URL, undo: UndoManager?) -> URL? {
    let url = ops.uniqueFolderURL(in: folder, baseName: String(localized: "未命名文件夹"))
    do {
      try ops.createFolder(at: url)
      refresh(selecting: url)
      registerCreateUndo(url, isFolder: true, undo: undo)
      return url
    } catch {
      lastError = error.localizedDescription
      return nil
    }
  }

  /// 重命名；返回新 URL（失败为 nil）。撤销/重做随调用链自动注册
  @discardableResult
  func rename(_ node: FileNode, to newName: String, undo: UndoManager?) -> URL? {
    do {
      let newURL = try ops.rename(at: node.id, to: newName)
      if newURL != node.id {
        refresh(selecting: newURL)
        onFileMoved?(node.id, newURL)
        undo?.registerUndo(withTarget: self) { target in
          target.rename(FileNode(id: newURL, name: newURL.lastPathComponent, kind: node.kind), to: node.name, undo: undo)
        }
        undo?.setActionName(String(localized: "重命名"))
      }
      return newURL
    } catch {
      lastError = error.localizedDescription
      return nil
    }
  }

  /// 移动到目标文件夹；返回新 URL（失败为 nil）
  @discardableResult
  func move(_ node: FileNode, toFolder folder: URL, undo: UndoManager?) -> URL? {
    // 防御：文件夹不能移入自身或其后代
    if node.isFolder {
      let nodePath = node.id.path
      if folder.path == nodePath || folder.path.hasPrefix(nodePath + "/") {
        lastError = String(localized: "不能移动到自身或其子文件夹内")
        return nil
      }
    }
    do {
      let newURL = try ops.move(at: node.id, toFolder: folder)
      if newURL != node.id {
        // FR-2.5：md 跨目录移动后重写相对图片链接（保持指向原目标）；
        // 打开中的标签由 EditorStore.fileDidMove 检测磁盘变化并重载
        if node.kind == .markdown {
          rewriteImageLinksAfterMove(from: node.id, to: newURL)
        }
        refresh(selecting: newURL)
        onFileMoved?(node.id, newURL)
        undo?.registerUndo(withTarget: self) { target in
          target.move(
            FileNode(id: newURL, name: node.name, kind: node.kind),
            toFolder: node.id.deletingLastPathComponent(),
            undo: undo
          )
        }
        undo?.setActionName(String(localized: "移动"))
      }
      return newURL
    } catch {
      lastError = error.localizedDescription
      return nil
    }
  }

  /// md 移动后重写磁盘上的相对图片链接（FR-2.5 验收：移动后相对链接自动修正）
  private func rewriteImageLinksAfterMove(from oldURL: URL, to newURL: URL) {
    guard let content = try? String(contentsOf: newURL, encoding: .utf8) else { return }
    let rewritten = MarkdownImageLinkRewriter.rewrite(
      markdown: content,
      fromOldDir: oldURL.deletingLastPathComponent(),
      toNewDir: newURL.deletingLastPathComponent()
    )
    guard rewritten != content else { return }
    do {
      try rewritten.write(to: newURL, atomically: true, encoding: .utf8)
    } catch {
      Logger.workspace.error("移动后重写图片链接失败 \(newURL.path, privacy: .public): \(error.localizedDescription, privacy: .public)")
    }
  }

  /// 移入系统废纸篓（可从废纸篓恢复；不注册 Cmd+Z，对齐 PRD 验收口径）。
  /// 返回是否成功——调用方据此决定标签联动（失败时文件仍在磁盘上，转草稿会丢未落盘编辑）
  @discardableResult
  func trash(_ node: FileNode) -> Bool {
    do {
      try ops.trash(at: node.id)
      if selection == node { selection = nil }
      refresh()
      return true
    } catch {
      lastError = error.localizedDescription
      return false
    }
  }

  // MARK: - 撤销辅助

  /// 记录创建类型（file/folder），重做时按类型重建——否则文件夹会被重做成空文件
  private func registerCreateUndo(_ url: URL, isFolder: Bool, undo: UndoManager?) {
    undo?.registerUndo(withTarget: self) { target in
      target.trashCreated(url, isFolder: isFolder, undo: undo)
    }
    undo?.setActionName(String(localized: "新建"))
  }

  /// 「新建」的撤销 = 入废纸篓；并注册重做
  private func trashCreated(_ url: URL, isFolder: Bool, undo: UndoManager?) {
    try? ops.trash(at: url)
    // 联动标签转草稿（含文件夹后代）：否则标签仍指向废纸篓路径，
    // 下一次击键的自动保存会在原路径重建文件，撤销被静默抵销
    onFileTrashed?(url)
    refresh()
    undo?.registerUndo(withTarget: self) { target in
      target.recreate(url, isFolder: isFolder, undo: undo)
    }
  }

  private func recreate(_ url: URL, isFolder: Bool, undo: UndoManager?) {
    if isFolder {
      try? ops.createFolder(at: url)
    } else {
      try? ops.createFile(at: url)
    }
    refresh(selecting: url)
    undo?.registerUndo(withTarget: self) { target in
      target.trashCreated(url, isFolder: isFolder, undo: undo)
    }
  }

  private func scan(_ url: URL, showLoading: Bool = false, completion: (() -> Void)? = nil) {
    if showLoading { isLoading = true }
    scanTask = Task.detached(priority: .userInitiated) { [weak self] in
      let tree = Self.scan(url: url, depth: 0)
      // 转强引用（let）：消除“并发代码捕获 var self”的 Swift 6 预警
      guard !Task.isCancelled, let self else { return }
      await MainActor.run {
        guard !Task.isCancelled else { return }
        self.root = tree
        self.isLoading = false
        completion?()
      }
    }
  }

  /// 递归扫描：跳过隐藏文件；过滤不受支持的文件；目录一律保留。
  /// 排序规则：文件夹在前，同类按本地化文件名排序（访达一致）。
  private static func scan(url: URL, depth: Int) -> FileNode {
    let fileManager = FileManager.default
    var isDirectory: ObjCBool = false
    fileManager.fileExists(atPath: url.path, isDirectory: &isDirectory)
    let kind = FileNode.kind(for: url, isDirectory: isDirectory.boolValue)

    var children: [FileNode]?
    if isDirectory.boolValue {
      if depth < maxDepth {
        // 排除大型依赖/版本控制目录（连子树都不进，避免上万文件的灾难性扫描）
        if depth > 0, Self.excludedDirectoryNames.contains(url.lastPathComponent) {
          return FileNode(id: url, name: url.lastPathComponent, kind: .other, children: nil)
        }
        let urls = (try? fileManager.contentsOfDirectory(
          at: url,
          includingPropertiesForKeys: [.isDirectoryKey],
          options: [.skipsHiddenFiles]
        )) ?? []
        children = urls
          .map { scan(url: $0, depth: depth + 1) }
          .filter { node in
            // 仅过滤不受支持的文件；目录一律保留（空目录也可见，
            // 否则新建的文件夹会从树中"消失"，表现为新建没反应）
            node.kind != .other
          }
          .sorted { lhs, rhs in
            if lhs.isFolder != rhs.isFolder { return lhs.isFolder }
            return lhs.name.localizedStandardCompare(rhs.name) == .orderedAscending
          }
      } else {
        children = []
      }
    }
    return FileNode(id: url, name: url.lastPathComponent, kind: kind, children: children)
  }
}
