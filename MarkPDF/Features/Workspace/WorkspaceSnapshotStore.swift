import Foundation
import os

/// 工作区快照的单一所有者（v1.5 多窗口）：Snapshot + UserDefaults + 防抖落盘。
/// App 级单实例，各窗口的 WorkspaceStateStore（facade）共享读写——
/// 若每窗口各持一份完整 Snapshot 副本，互相整体覆盖会丢别的窗口的槽位。
@MainActor
final class WorkspaceSnapshotStore: ObservableObject {
  /// 单个标签的快照（path 为 nil 表示未命名草稿）
  struct TabState: Codable, Equatable {
    var path: String?
    var kind: String
  }

  /// 退出时一个窗口的恢复项：工作区或独立单文件窗口
  enum OpenWindowState: Codable, Equatable {
    case workspace(rootPath: String)
    case standaloneFile(path: String)
  }

  /// 单个工作区的现场（标签组 + 折叠态）
  struct WorkspaceSnapshot: Codable, Equatable {
    var collapsedFolders: [String] = []
    var groups: [[TabState]] = []
    /// 各组激活标签路径（草稿激活为 nil）
    var activeTabs: [String?] = []
    var activeGroup: Int = 0
    /// AI 助手面板显隐（FR-AI.2；Optional 保旧快照可解码，nil = 关）
    var aiAssistantVisible: Bool? = nil
  }

  struct Snapshot: Codable, Equatable {
    /// 单书签（v1 遗留）：解码时迁入 bookmarks[lastRootPath]，不再写入
    var rootBookmark: Data? = nil
    /// 逐工作区 security-scoped bookmark（v1.5 多窗口恢复）
    var bookmarks: [String: Data] = [:]
    /// 最后使用的工作区路径（槽位 key，v2 新增）
    var lastRootPath: String? = nil
    /// 退出时开着的工作区窗口（旧格式；新快照仍写入供向后兼容）
    var openWindowRoots: [String] = []
    /// 退出时开着的全部窗口（含独立单文件；nil = 旧快照尚未记录）
    var openWindows: [OpenWindowState]? = nil
    /// 点 × 关掉最后一个窗口后，从 App 图标重新打开时使用。
    var lastClosedWindow: OpenWindowState? = nil
    /// 独立文件路径 -> security-scoped bookmark（文件本身的 Finder 授权不跨进程）
    var fileBookmarks: [String: Data] = [:]
    /// 各工作区现场（按根路径分槽，v2 新增）
    var workspaces: [String: WorkspaceSnapshot] = [:]
    /// md 文件路径 -> 上次光标行（1 起；按文件路径 key，天然跨工作区共享）
    var cursorLines: [String: Int] = [:]
    // —— 以下为 v1 遗留字段：仅解码迁移用（归入 lastRoot 槽位），不再写入 ——
    var collapsedFolders: [String] = []
    var groups: [[TabState]] = []
    var activeTabs: [String?] = []
    var activeGroup: Int = 0

    /// 兼容解码：缺失字段回退默认（快照格式向后演进时不炸）
    init(from decoder: Decoder) throws {
      let container = try decoder.container(keyedBy: CodingKeys.self)
      rootBookmark = try container.decodeIfPresent(Data.self, forKey: .rootBookmark)
      bookmarks = try container.decodeIfPresent([String: Data].self, forKey: .bookmarks) ?? [:]
      lastRootPath = try container.decodeIfPresent(String.self, forKey: .lastRootPath)
      openWindowRoots = try container.decodeIfPresent([String].self, forKey: .openWindowRoots) ?? []
      openWindows = try container.decodeIfPresent([OpenWindowState].self, forKey: .openWindows)
      lastClosedWindow = try container.decodeIfPresent(OpenWindowState.self, forKey: .lastClosedWindow)
      fileBookmarks = try container.decodeIfPresent([String: Data].self, forKey: .fileBookmarks) ?? [:]
      workspaces = try container.decodeIfPresent([String: WorkspaceSnapshot].self, forKey: .workspaces) ?? [:]
      cursorLines = try container.decodeIfPresent([String: Int].self, forKey: .cursorLines) ?? [:]
      collapsedFolders = try container.decodeIfPresent([String].self, forKey: .collapsedFolders) ?? []
      groups = try container.decodeIfPresent([[TabState]].self, forKey: .groups) ?? []
      activeTabs = try container.decodeIfPresent([String?].self, forKey: .activeTabs) ?? []
      activeGroup = try container.decodeIfPresent(Int.self, forKey: .activeGroup) ?? 0
      // 旧单书签迁入多书签表（v1.5：每工作区一份，重启可恢复多窗口）；
      // 更旧的 v1 快照没有 lastRootPath，此时保留单书签字段——
      // 恢复时解析出真实路径再收敛进 bookmarks（见 WorkspaceStateStore.restoreWorkspace）
      if let rootBookmark, let lastRootPath {
        if bookmarks[lastRootPath] == nil {
          bookmarks[lastRootPath] = rootBookmark
        }
        self.rootBookmark = nil
      }
    }

    init() {}
  }

  private let defaults: UserDefaults
  private let debouncer = Debouncer(interval: 0.5)
  private static let defaultsKey = "workspaceSnapshot.v1"
  /// 当前状态（facade 增量更新后调 schedulePersist）
  var state: Snapshot

  // A folder selected in this process may still be accessible even when the
  // system cannot issue a persistent bookmark. Never persist these URLs as grants.
  private(set) var sessionFolders: [String: URL] = [:]
  private let makeFolderBookmark: (URL) throws -> Data

  init(
    defaults: UserDefaults = .standard,
    makeFolderBookmark: @escaping (URL) throws -> Data = {
      try $0.bookmarkData(options: .withSecurityScope, includingResourceValuesForKeys: nil, relativeTo: nil)
    }
  ) {
    self.makeFolderBookmark = makeFolderBookmark
    self.defaults = defaults
    if let data = defaults.data(forKey: Self.defaultsKey),
      let decoded = try? JSONDecoder().decode(Snapshot.self, from: data)
    {
      state = decoded
    } else {
      state = Snapshot()
    }
  }

  /// Capture the original user-selected URL before the asynchronous tree scan.
  /// A failed refresh must not destroy an existing valid bookmark.
  func rememberFolder(_ url: URL, for path: String) {
    do {
      state.bookmarks[path] = try makeFolderBookmark(url)
      sessionFolders[path] = nil
    } catch {
      sessionFolders[path] = url
      Logger.workspace.error("无法保存工作区授权: \(error.localizedDescription, privacy: .private)")
    }
    schedulePersist()
  }

  func schedulePersist() {
    debouncer.schedule { [weak self] in
      self?.persist()
    }
  }

  /// 记录当前开着的全部窗口，并为独立文件保存安全作用域书签。
  /// 旧版只记工作区根，导致最后只开过单文件时重启却回退到更早的工作区。
  func recordOpenWindows(_ windows: [OpenWindowState], lastClosedWindow: OpenWindowState? = nil) {
    var next = state
    next.openWindows = windows
    next.lastClosedWindow = windows.isEmpty ? lastClosedWindow : nil
    next.openWindowRoots = windows.compactMap { window in
      if case .workspace(let rootPath) = window { return rootPath }
      return nil
    }
    let candidates = windows + [next.lastClosedWindow].compactMap { $0 }
    for case .standaloneFile(let path) in candidates where next.fileBookmarks[path] == nil {
      let url = URL(fileURLWithPath: path)
      next.fileBookmarks[path] = try? url.bookmarkData(
        options: .withSecurityScope,
        includingResourceValuesForKeys: nil,
        relativeTo: nil
      )
    }
    guard next != state else { return }
    state = next
    schedulePersist()
  }

  /// 旧调用/旧测试入口：只记录工作区窗口
  func recordOpenWindowRoots(_ roots: [String]) {
    recordOpenWindows(roots.map { .workspace(rootPath: $0) })
  }

  /// 启动优先恢复仍开着的窗口，无活窗时恢复刚关闭的最后一窗。
  /// 旧快照没有 openWindows 时沿用原工作区恢复逻辑。
  /// 明确记录的工作区即使丢失书签也要保留重新授权入口，不能回退到无关的旧目录。
  func windowsToRestore() -> [OpenWindowState] {
    if let openWindows = state.openWindows {
      let windows = openWindows.isEmpty ? [state.lastClosedWindow].compactMap { $0 } : openWindows
      var seen = Set<String>()
      return windows.filter { window in
        switch window {
        case .workspace(let rootPath):
          guard state.bookmarks[rootPath] != nil || state.workspaces[rootPath] != nil else { return false }
          return seen.insert("w:" + rootPath).inserted
        case .standaloneFile(let path):
          return state.fileBookmarks[path] != nil && seen.insert("f:" + path).inserted
        }
      }
    }
    return workspaceRootsToRestore().map { .workspace(rootPath: $0) }
  }

  /// 启动应恢复的工作区列表（旧格式兼容）：优先上次开着的窗口，
  /// 空列表回退最后工作区；只保留仍有书签的（授权失效的开不了）
  func workspaceRootsToRestore() -> [String] {
    Self.rootsToRestore(openWindowRoots: state.openWindowRoots, lastRootPath: state.lastRootPath, bookmarks: state.bookmarks)
  }

  nonisolated static func rootsToRestore(
    openWindowRoots: [String],
    lastRootPath: String?,
    bookmarks: [String: Data]
  ) -> [String] {
    let candidates = openWindowRoots.isEmpty ? [lastRootPath].compactMap { $0 } : openWindowRoots
    var seen = Set<String>()
    return candidates.filter { bookmarks[$0] != nil && seen.insert($0).inserted }
  }

  private func persist() {
    guard let data = try? JSONEncoder().encode(state) else { return }
    defaults.set(data, forKey: Self.defaultsKey)
  }

  /// 立即落盘挂起的快照（退出前调用）
  func flush() {
    debouncer.fire()
  }
}
