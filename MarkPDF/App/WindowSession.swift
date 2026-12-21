import AppKit
import PDFKit
import SwiftUI
import os

/// 单窗口的状态容器（v1.5 多窗口）：每个窗口一套独立的工作区/标签/阅读/AI 状态，
/// 跨 store 接线（原 ContentView.onAppear 闭包总线）收口在 wireUp。
/// 共享层（设置/密钥/快照存储/最近打开等）由 App 注入，跨窗口单实例
@MainActor
final class WindowSession: ObservableObject, Identifiable {
  let id = UUID()
  let workspaceStore = WorkspaceStore()
  let tabStore = TabStore()
  /// 边栏布局（宽度/显隐；独立 store：拖拽 60Hz 状态不牵动重内容视图）
  let panelLayout = PanelLayoutStore()
  /// 标签拖拽协调（独立于 TabStore：拖拽指针 60Hz 发布只让 TabBarView 重算）
  let tabDragStore = TabDragStore()
  let pdfStore = PDFReaderStore()
  let pdfBookmarksStore = PDFBookmarksStore()
  let imageStore = ImagePreviewStore()
  let annotationStore = PDFAnnotationStore()
  let searchStore = SearchStore()
  let backlinksStore = BacklinksStore()
  let stateStore: WorkspaceStateStore
  let aiChatStore: AIChatStore
  /// 本窗口的 NSWindow（WindowAccessor 解析后回填；聚焦/列宽调整/关窗 flush 用）
  weak var window: NSWindow?
  /// 窗口路由中枢（打开工作区/外部文件时决定聚焦还是开新窗）
  weak var coordinator: WindowCoordinator?

  private var isWired = false

  init(
    snapshotStore: WorkspaceSnapshotStore,
    aiSettings: AISettingsStore,
    aiKeys: AIKeyStore,
    aiSessions: AISessionRepository
  ) {
    stateStore = WorkspaceStateStore(snapshotStore: snapshotStore)
    aiChatStore = AIChatStore(
      settings: aiSettings,
      service: AIService(keys: aiKeys),
      repository: aiSessions
    )
  }

  /// 本窗口全部现场立即落盘（关窗/退出前）。
  /// 标注写回仅在退出进程时阻塞等待（过后再无机会写）；普通关窗进程仍存活，
  /// 后台串行队列会把提交跑完，sync 等在途长任务只会把卡顿搬回主线程
  func flush() {
    tabStore.flushAll()
    annotationStore.flushPendingWrites(blocking: coordinator?.isTerminating ?? false)
    stateStore.flush()
    aiChatStore.flush()
  }

  func toggleAssistant() {
    if !panelLayout.isDetailPanelPresented {
      panelLayout.isDetailPanelPresented = true
      workspaceStore.isAIAssistantPresented = true
    } else {
      workspaceStore.isAIAssistantPresented.toggle()
    }
  }

  // MARK: - 窗口任务

  /// 就地打开工作区（空窗口或新窗口领到 .workspace 任务时）
  func openWorkspaceInPlace(_ folder: URL) {
    // Keep unsaved editors alive in their own window.
    if tabStore.groups.contains(where: { group in
      group.activeCSVStore?.csvSession.editing == true || group.editorStores.values.contains(where: { $0.hasUnsavedChanges })
    }),
      let coordinator {
      coordinator.requestWindow(.workspace(folder))
      return
    }
    stateStore.switchWorkspace(to: folder, workspaceStore: workspaceStore, tabStore: tabStore)
  }

  /// 执行新窗口的初始任务（工作区 / 恢复 / 单文件 / 工作区+文件）
  func apply(_ request: WindowCoordinator.WindowRequest) {
    switch request {
    case .empty:
      break
    case .workspace(let folder):
      openWorkspaceInPlace(folder)
    case .restoreWorkspace(let rootPath):
      restoreWorkspace(rootPath: rootPath)
    case .file(let file):
      tabStore.open(url: file)
    case .restoreFile(let path):
      restoreStandaloneFile(path: path)
    case .workspaceWithFile(let root, let file):
      openWorkspaceInPlace(root)
      tabStore.open(url: file)
    }
  }

  /// 按快照恢复一个工作区窗口（书签取沙盒授权 → 打开 → 恢复标签现场）。
  /// 顺序不可换：restoreWorkspace 先建立授权，restoreTabs 读文件先于授权必 EPERM
  func restoreWorkspace(rootPath: String?) {
    stateStore.restoreWorkspace(into: workspaceStore, rootPath: rootPath)
    stateStore.restoreTabs(into: tabStore)
  }

  /// 恢复独立文件（无工作区）；书签失效时保留空窗，不回退打开无关旧工作区。
  func restoreStandaloneFile(path: String) {
    guard let url = stateStore.restoreStandaloneFile(path: path) else { return }
    tabStore.open(url: url)
  }

  // MARK: - 跨 store 接线（原 ContentView.onAppear；每窗口一次）

  func wireUp(recentsStore: RecentFilesStore, favoritesStore: FavoritesStore) {
    guard !isWired else { return }
    isWired = true

    // 重命名/移动成功（含撤销/重做链）→ 标签页路径跟随；
    // 撤销在 WorkspaceStore 内闭环、不经过视图层，需在 Store 层统一通知
    workspaceStore.onFileMoved = { [weak self, weak recentsStore, weak favoritesStore] oldURL, newURL in
      guard let self else { return }
      // AI 会话先换键：随后标签联动触发的 bindDocument(新 URL) 命中同键幂等返回
      self.aiChatStore.rekeySessions(from: oldURL, to: newURL)
      self.tabStore.fileDidMove(from: oldURL, to: newURL)
      // 最近打开/收藏的条目随路径平移（同一条管道，改名后列表不断线）
      let oldPath = oldURL.standardizedFileURL.path
      let newPath = newURL.standardizedFileURL.path
      recentsStore?.rekey(from: oldPath, to: newPath)
      favoritesStore?.rekey(from: oldPath, to: newPath)
    }
    // Store 内路径的入废纸篓（撤销「新建」）：标签转草稿（含文件夹后代），
    // 否则标签仍指向废纸篓路径，自动保存会在原路径把文件复活
    workspaceStore.onFileTrashed = { [weak self] url in
      self?.tabStore.fileWasTrashed(url)
    }
    // 工作区根被外部改名/移动（restoreWorkspace 书签解析发现）：外部存储一起平移
    stateStore.onWorkspaceRootMoved = { [weak self, weak recentsStore, weak favoritesStore] oldPath, newPath in
      guard let self else { return }
      self.aiChatStore.rekeySessions(
        from: URL(fileURLWithPath: oldPath), to: URL(fileURLWithPath: newPath))
      recentsStore?.rekey(from: oldPath, to: newPath)
      favoritesStore?.rekey(from: oldPath, to: newPath)
    }
    // 打开工作区（⌘⇧O/菜单/空状态按钮统一走此钩子）：经窗口路由——
    // 目标已有窗口则聚焦，本窗尚无工作区则就地打开，否则开新窗口（本窗原样不动）
    workspaceStore.onOpenFolder = { [weak self] url in
      guard let self else { return }
      guard let coordinator = self.coordinator else {
        return self.openWorkspaceInPlace(url)
      }
      coordinator.handleOpenWorkspace(url, requesting: self)
    }
    tabStore.onOpenFile = { [weak self, weak recentsStore] url in
      guard let root = self?.workspaceStore.root?.id else { return }
      recentsStore?.record(url, forRoot: root)
    }
    tabStore.onStructureChange = { [weak self] in
      guard let self else { return }
      self.stateStore.tabsDidChange(groups: self.tabStore.groups, activeGroupID: self.tabStore.activeGroupID)
      // 独立文件没有工作区事件，标签变化也要更新窗口恢复清单与文件书签
      self.coordinator?.publishOpenWindows()
      // 文件树高亮始终跟随当前激活标签（打开新文件 / 切换标签 / 切换分栏组统一入口）
      let activeURL = self.tabStore.activeGroup.activeTab?.url
      self.workspaceStore.selection = activeURL.flatMap { self.workspaceStore.node(for: $0) }
      // AI 会话按文档隔离（FR-AI.3 v1.2）：激活标签变化即切线程（同 key 幂等）
      self.aiChatStore.bindDocument(activeURL)
      // 切节预热（v1.2 性能）：激活 PDF 后台预切并缓存，首次 AI 提问不再现场解析。
      // 后台自建 PDFDocument（不碰主线程的 pdfView.document，对象单线程归属）
      if self.tabStore.activeGroup.activeTab?.kind == .pdf, let url = activeURL,
        !DocumentSectionCache.shared.isCached(url) {
        Task.detached(priority: .utility) {
          _ = DocumentSectionCache.shared.sections(for: url) {
            PDFDocument(url: url).map { DocumentSectioner.fromPDF($0) }
          }
        }
      }
    }
    tabStore.onEditorCursorLine = { [weak self] url, line in
      self?.stateStore.recordCursor(url: url, line: line)
    }
    workspaceStore.onStateChange = { [weak self] in
      guard let self else { return }
      self.stateStore.workspaceDidChange(
        root: self.workspaceStore.root?.id,
        collapsedFolders: self.workspaceStore.collapsedFolders,
        aiAssistantVisible: self.workspaceStore.isAIAssistantPresented
      )
      // 恢复标签时文件树通常还在后台扫描，根节点首次到达后补选当前文件。
      if self.workspaceStore.isLoading, let root = self.workspaceStore.root,
        root.id.standardizedFileURL.path == self.stateStore.currentRootPath,
        let url = self.tabStore.activeGroup.activeTab?.url
      {
        self.workspaceStore.selection = root.find(url)
      }
      // 反链解析所需根目录（纯赋值，折叠态变化时同值覆盖无副作用）；
      // 重扫已分流到 onMarkdownFilesChange，自动保存/折叠不再全量重读 md
      self.backlinksStore.setWorkspaceRoot(self.workspaceStore.root?.id)
      // AI 会话随工作区载入/落盘（同根幂等；root 为扫描完成后异步赋值，届时再触发）
      self.aiChatStore.workspaceDidChange(root: self.workspaceStore.root?.id)
      // 窗口清单跟随（开窗/切工作区即落盘；同值跳过，折叠态等路过事件无开销）
      self.coordinator?.publishOpenWindows()
    }
    // 反向链接（FR-5.4）：仅 md 文件集合实际变化（新增/删除/重命名/外部变更）后重扫，新引用 5s 内出现
    workspaceStore.onMarkdownFilesChange = { [weak self] in
      self?.backlinksStore.refresh()
    }
    // 全文搜索候选（FR-6.2）：工作区全部文件
    searchStore.filesProvider = { [weak self] in
      self?.workspaceStore.allFiles.map(\.id) ?? []
    }
    // 反向链接候选（FR-5.4）：仅 md 文件
    backlinksStore.filesProvider = { [weak self] in
      self?.workspaceStore.allFiles.filter { $0.kind == .markdown }.map(\.id) ?? []
    }
    backlinksStore.setWorkspaceRoot(workspaceStore.root?.id)
    wireAIContextSources()
    wireAIChangeEnvironment()
  }

  /// 外部打开路由接线（v1.5①：首窗承接，保持单窗口时代行为；②改窗口感知路由）
  func wireExternalOpen(_ externalOpen: ExternalOpenCoordinator) {
    externalOpen.openFileTab = { [weak self] url in
      self?.tabStore.open(url: url)
    }
    externalOpen.currentRootPath = { [weak self] in
      self?.stateStore.currentRootPath
    }
    externalOpen.switchWorkspaceTo = { [weak self] url in
      guard let self else { return }
      self.stateStore.switchWorkspace(to: url, workspaceStore: self.workspaceStore, tabStore: self.tabStore)
    }
  }

  /// AI 助手上下文源（FR-AI.2 两层：选区 / 当前文档；工作区工具 v1.3）
  private var activePDFView: PDFView? {
    guard let view = pdfStore.pdfView, let source = view.document?.documentURL,
      let target = tabStore.activeGroup.activeTab?.url,
      WindowCoordinator.normalize(source) == WindowCoordinator.normalize(target) else { return nil }
    return view
  }

  private func wireAIContextSources() {
    aiChatStore.contextSources.isPDFActive = { [weak self] in
      self?.tabStore.activeGroup.activeTab?.kind == .pdf
    }
    aiChatStore.contextSources.pdfSelection = { [weak self] in
      guard let raw = self?.activePDFView?.currentSelection?.string else { return nil }
      let text = TranslationTextNormalizer.normalize(raw)
      return text.isEmpty ? nil : text
    }
    aiChatStore.contextSources.mdSelection = { [weak self] completion in
      guard let store = self?.tabStore.activeEditorStore else { return completion(nil) }
      store.fetchSelection { text in
        completion((text?.isEmpty ?? true) ? nil : text)
      }
    }
    aiChatStore.contextSources.activeDocument = { [weak self] budget in
      guard let self, let tab = self.tabStore.activeGroup.activeTab else { return nil }
      switch tab.kind {
      case .markdown:
        guard let store = self.tabStore.activeEditorStore, !store.isLoading else { return nil }
        return (name: tab.title, text: store.text)
      case .pdf:
        guard let document = self.activePDFView?.document else { return nil }
        // 逐页拼接、到预算即停（大 PDF 全量 string 提取可达百 ms 级；
        // 预算随所选模型窗口动态传入，v1.2）
        var text = ""
        for index in 0..<document.pageCount {
          guard text.count < budget else { break }
          if let page = document.page(at: index)?.string {
            text += page + "\n"
          }
        }
        return text.isEmpty ? nil : (name: tab.title, text: text)
      default:
        return nil
      }
    }
    // 结构切节（超预算两遍路由用，v1.2）：md 标题树 / PDF 书签（无书签每页一节）。
    // md 用编辑器实时文本（未落盘也准，切节快不缓存）；PDF 走缓存（预热后免主线程解析）
    aiChatStore.contextSources.documentSections = { [weak self] in
      guard let self, let tab = self.tabStore.activeGroup.activeTab else { return nil }
      switch tab.kind {
      case .markdown:
        guard let store = self.tabStore.activeEditorStore, !store.isLoading else { return nil }
        return DocumentSectioner.fromMarkdown(store.text)
      case .pdf:
        guard let url = tab.url else { return nil }
        return DocumentSectionCache.shared.sections(for: url) {
          self.activePDFView?.document.map { DocumentSectioner.fromPDF($0) }
        }
      default:
        return nil
      }
    }
    // 工作区工具（v1.3 agent 循环）：根 + 文件清单供工具执行与 system 提示
    aiChatStore.contextSources.workspaceFiles = { [weak self] in
      let files = self?.workspaceStore.allFiles
        .filter { $0.kind == .markdown || $0.kind == .pdf }
        .map(\.id) ?? []
      return (root: self?.workspaceStore.root?.id, files: files)
    }
  }

  /// AI 写提案应用环境（FR-AI.5）：文件开着（本窗口优先，再查其他窗口）走内核，
  /// 未开走磁盘；新建走独立创建并开标签
  private func wireAIChangeEnvironment() {
    aiChatStore.liveTextProvider = { [weak self] url in
      self?.findEditorStore(for: url)?.text
    }
    aiChatStore.changeStore.applierEnvironment = AIChangeApplier.Environment(
      findEditorStore: { [weak self] url in
        self?.findEditorStore(for: url)
      },
      applyViaKernel: { store, text, completion in
        store.applyEdits(text, completion: completion)
      },
      // 内核成功也同步 Native store 并落盘：Web contentChanged 有防抖，不能让
      // 卡片先完成而 store.text 仍是旧文；内核不活时同一闭包兼作回退。
      persistViaStore: { store, text in
        store.contentDidChange(text)
        store.flushPendingSave()
      },
      workspaceRoot: { [weak self] in
        self?.workspaceStore.root?.id
      },
      highlightApplied: { [weak self] url, ranges, firstLine in
        self?.findEditorStore(for: url)?.highlightAIChanges(ranges, scrollTo: firstLine)
      },
      openTab: { [weak self] url in
        self?.tabStore.open(url: url)
      },
      refreshTree: { [weak self] in
        self?.workspaceStore.refresh()
      },
      trashFile: { url in
        var resultingItem: NSURL?
        do {
          try FileManager.default.trashItem(at: url, resultingItemURL: &resultingItem)
          return true
        } catch {
          Logger.workspace.error("AI 撤销入废纸篓失败 \(url.lastPathComponent, privacy: .public)")
          return false
        }
      },
      notifyTrashed: { [weak self] url in
        self?.tabStore.fileWasTrashed(url)
      }
    )
  }

  /// 跨窗口查找打开中文件的编辑状态（符号链接归一同口径；本窗口优先）
  func findEditorStore(for url: URL) -> EditorStore? {
    let key = WindowCoordinator.normalize(url)
    for group in tabStore.groups {
      for tab in group.tabs where tab.url.map(WindowCoordinator.normalize) == key {
        return group.editorStores[tab.id]
      }
    }
    for session in coordinator?.sessions ?? [] where session !== self {
      for group in session.tabStore.groups {
        for tab in group.tabs where tab.url.map(WindowCoordinator.normalize) == key {
          return group.editorStores[tab.id]
        }
      }
    }
    return nil
  }
}
