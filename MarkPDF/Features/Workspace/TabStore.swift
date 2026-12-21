import Foundation

/// 标签页总控（FR-1.4）：1~2 个标签组（单栏/左右分栏）、激活组、跨组移动。
@MainActor
final class TabStore: ObservableObject {
  @Published private(set) var groups: [TabGroup] {
    didSet { onStructureChange?() }
  }
  @Published var activeGroupID: TabGroup.ID {
    didSet { onStructureChange?() }
  }
  /// 文件被打开的回调（FR-1.5 最近打开记录；由 App 层接线，与工作区根路径关联）
  var onOpenFile: ((URL) -> Void)?
  /// 标签结构变化回调（FR-1.6 快照保存；由 App 层接线）
  var onStructureChange: (() -> Void)?
  /// 光标行上报（FR-1.6；经 TabGroup 转发到 App 层）
  var onEditorCursorLine: ((URL, Int) -> Void)?

  init() {
    let group = TabGroup()
    groups = [group]
    activeGroupID = group.id
    wireGroup(group)
    group.openDraft(blank: false)
  }

  /// 组回调接线：结构变化与光标上报转发到 Store 级闭包
  private func wireGroup(_ group: TabGroup) {
    group.onStructureChange = { [weak self] in
      self?.objectWillChange.send()
      self?.onStructureChange?()
    }
    group.onEditorCursorLine = { [weak self] url, line in
      self?.onEditorCursorLine?(url, line)
    }
  }

  /// 新建已接线的组
  private func makeGroup() -> TabGroup {
    let group = TabGroup()
    wireGroup(group)
    return group
  }

  var isSplit: Bool { groups.count > 1 }

  var activeGroup: TabGroup {
    groups.first { $0.id == activeGroupID } ?? groups[0]
  }

  /// 保存和关闭共用文本状态，Markdown 专用命令仍只使用 activeEditorStore。
  var activeCSVStore: EditorStore? { activeGroup.activeCSVStore }
  var activeTextStore: EditorStore? { activeEditorStore ?? activeCSVStore }

  var activeEditorStore: EditorStore? {
    activeGroup.activeEditorStore
  }

  /// 在所有组中查找已打开该文件的标签（草稿 url 为 nil，不参与匹配；
  /// 符号链接归一比较——同一份文件经不同路径形态打开也只认一个实例）
  private func findOpenTab(url: URL) -> (group: TabGroup, tab: EditorTab)? {
    let key = url.standardizedFileURL.resolvingSymlinksInPath().path
    for group in groups {
      if let tab = group.tabs.first(where: {
        $0.url?.standardizedFileURL.resolvingSymlinksInPath().path == key
      }) {
        return (group, tab)
      }
    }
    return nil
  }

  /// 打开文件：已在任一组打开则激活该组该标签（分栏时同一文件只允许一个实例，
  /// 否则两套 EditorStore 各自自动保存同一磁盘文件会互相覆盖），否则在当前组新建
  func open(_ node: FileNode) {
    closeUntouchedWelcomeDrafts()
    if let found = findOpenTab(url: node.id) {
      activeGroupID = found.group.id
      found.group.activate(found.tab)
    } else {
      activeGroup.open(node)
    }
    collapseEmptyGroups()
    onOpenFile?(node.id)
  }

  /// 打开真实文件前清场：未触碰的欢迎草稿（url 为 nil 且从未编辑）随开随关——
  /// 打开已有文件/工作区不再垫「未命名」欢迎页；用户动过字的草稿保留
  ///（草稿不落盘，关掉即丢内容，只能关确认没动过的）
  private func closeUntouchedWelcomeDrafts() {
    for group in groups {
      for tab in group.tabs where tab.url == nil {
        if group.editorStores[tab.id]?.hasUnsavedChanges == false {
          group.close(tab)
        }
      }
    }
  }

  /// 收起空组（多分栏时欢迎草稿可能是某组唯一标签）；只剩一个空组则保留。
  /// 必须在标签就位之后调用：清场时就收会把刚 toggleSplit 出来的空右组一并收掉，
  /// 文件落回左栏（分栏白点一次）
  private func collapseEmptyGroups() {
    while groups.count > 1, let empty = groups.first(where: { $0.tabs.isEmpty }) {
      groups.removeAll { $0.id == empty.id }
    }
    if !groups.contains(where: { $0.id == activeGroupID }) {
      activeGroupID = groups[0].id
    }
  }

  /// 按 URL 打开文件（导出笔记后打开、最近打开等场景）
  func open(url: URL) {
    open(FileNode(id: url, name: url.lastPathComponent, kind: FileNode.kind(for: url, isDirectory: false)))
  }

  /// 切换分栏：无则创建空右组；有则右组标签并回左组
  func toggleSplit() {
    if isSplit, let right = groups.last {
      for tab in right.tabs {
        let store = right.detach(tab)
        groups[0].attach(tab, store: store)
      }
      groups = [groups[0]]
      activeGroupID = groups[0].id
    } else {
      let right = makeGroup()
      groups.append(right)
    }
  }

  /// 把标签移到另一组（目标组不存在则先创建；before 指定插入位置，nil 移组尾）。
  /// 拖拽落点统一经此入口（组内重排走 TabGroup.moveTab，不经过这里）
  func moveTab(_ tab: EditorTab, from source: TabGroup, to target: TabGroup?, before targetTab: EditorTab? = nil) {
    let targetGroup = target ?? {
      let group = makeGroup()
      groups.append(group)
      return group
    }()
    guard source.id != targetGroup.id else { return }
    let store = source.detach(tab)
    if let targetTab {
      targetGroup.insert(tab, store: store, before: targetTab)
    } else {
      targetGroup.attach(tab, store: store)
    }
    activeGroupID = targetGroup.id
    collapseIfEmpty(source)
  }

  /// 空组自动收起（回到单栏）
  private func collapseIfEmpty(_ group: TabGroup) {
    guard groups.count > 1, group.tabs.isEmpty else { return }
    groups.removeAll { $0.id == group.id }
    activeGroupID = groups[0].id
  }

  /// 打开中的文件被重命名/移动：转发各组处理（FR-1.2 联动）
  func fileDidMove(from oldURL: URL, to newURL: URL) {
    for group in groups {
      group.fileDidMove(from: oldURL, to: newURL)
    }
  }

  /// 打开中的文件被移入废纸篓：对应标签的编辑状态转草稿（FR-1.2 联动）
  func fileWasTrashed(_ url: URL) {
    for group in groups {
      group.fileWasTrashed(url)
    }
  }

  /// 全部标签落盘（退出前兜底）
  func flushAll() {
    for group in groups {
      group.flushAll()
    }
  }

  // MARK: - 状态恢复（FR-1.6）

  /// restore 只执行一次：onAppear 每次进窗都触发，重复 restore 会用快照整体替换 groups、
  /// 丢弃内存中 TabGroup 持有的 EditorStore（含草稿正文，快照只有 path 不含正文）
  private var didRestore = false

  /// 从快照重建标签组与激活状态（启动恢复现场，只执行一次）。
  /// 空快照保留启动默认的草稿标签；直接操作 TabGroup，不触发打开记录/快照回写之外的副作用。
  func restore(tabStates: [[WorkspaceStateStore.TabState]], activeTabPaths: [String?], activeGroupIndex: Int) {
    guard !didRestore else { return }
    didRestore = true
    replaceAll(tabStates: tabStates, activeTabPaths: activeTabPaths, activeGroupIndex: activeGroupIndex)
  }

  /// 用快照整体替换当前标签（切换工作区用，可多次调用）。
  /// 会丢弃内存中的 EditorStore——调用方须先 flushAll 落盘未保存编辑（草稿不持久，见已知限制）。
  /// 空快照重置为初始空白草稿组（与 init 同态）。
  func replaceAll(tabStates: [[WorkspaceStateStore.TabState]], activeTabPaths: [String?], activeGroupIndex: Int) {
    let restored: [TabGroup] = tabStates.map { states in
      let group = makeGroup()
      for state in states {
        let url = state.path.map { URL(fileURLWithPath: $0) }
        let saved = FileNode.Kind(rawValue: state.kind) ?? .markdown
        // Older builds persisted CSV tabs as unsupported files.
        let kind = url.map { FileNode.kind(for: $0, isDirectory: false) } ?? saved
        let tab = EditorTab(url: url, kind: kind)
        // 动作阶段预建编辑状态（body 只读已建好的 store，不在视图更新途中创建）
        group.prepareStore(for: tab)
        group.tabs.append(tab)
      }
      return group
    }
    // 空组（如退出时残留的空白分栏）不恢复
    let nonEmpty = restored.filter { !$0.tabs.isEmpty }
    guard !nonEmpty.isEmpty else {
      // 无快照：重置为初始空白草稿组
      let group = makeGroup()
      groups = [group]
      activeGroupID = group.id
      group.openDraft(blank: false)
      return
    }
    groups = nonEmpty
    for (index, group) in groups.enumerated() {
      // 文件标签 id 即路径；草稿不可指认（id 为 UUID），回退到组尾标签
      let activePath = index < activeTabPaths.count ? activeTabPaths[index] : nil
      group.activeTabID = activePath ?? group.tabs.last?.id
    }
    let safeIndex = min(max(activeGroupIndex, 0), groups.count - 1)
    activeGroupID = groups[safeIndex].id
  }
}
