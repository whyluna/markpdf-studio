import AppKit
import SwiftUI

/// 窗口根视图（v1.5 多窗口）：每个窗口 scene 一个 WindowSession（per-window store 全家），
/// 在此注入 environmentObject——视图层 @EnvironmentObject 声明零改动。
/// 共享 store（设置/密钥/收藏/最近/阅读位置等）由 App 在外层注入
struct WindowRootView: View {
  @StateObject private var session: WindowSession
  @Environment(\.openWindow) private var openWindow
  private let coordinator: WindowCoordinator
  private let snapshotStore: WorkspaceSnapshotStore
  private let externalOpen: ExternalOpenCoordinator
  private let recentsStore: RecentFilesStore
  private let favoritesStore: FavoritesStore

  init(
    coordinator: WindowCoordinator,
    snapshotStore: WorkspaceSnapshotStore,
    aiSettings: AISettingsStore,
    aiKeys: AIKeyStore,
    aiSessions: AISessionRepository,
    externalOpen: ExternalOpenCoordinator,
    recentsStore: RecentFilesStore,
    favoritesStore: FavoritesStore
  ) {
    self.coordinator = coordinator
    self.snapshotStore = snapshotStore
    self.externalOpen = externalOpen
    self.recentsStore = recentsStore
    self.favoritesStore = favoritesStore
    _session = StateObject(
      wrappedValue: WindowSession(
        snapshotStore: snapshotStore,
        aiSettings: aiSettings,
        aiKeys: aiKeys,
        aiSessions: aiSessions
      )
    )
  }

  var body: some View {
    ContentView()
      .environmentObject(session)
      .environmentObject(session.workspaceStore)
      .environmentObject(session.tabStore)
      .environmentObject(session.tabDragStore)
      .environmentObject(session.panelLayout)
      .environmentObject(session.pdfStore)
      .environmentObject(session.pdfBookmarksStore)
      .environmentObject(session.imageStore)
      .environmentObject(session.annotationStore)
      .environmentObject(session.searchStore)
      .environmentObject(session.backlinksStore)
      .environmentObject(session.stateStore)
      .environmentObject(session.aiChatStore)
      .background(
        WindowAccessor { window, accessor in
          guard session.window !== window else { return }
          // 换挂到别的窗口前先摘旧 observer（旧窗关闭不得对本 session 再 flush/unregister）
          accessor.removeCloseObserver()
          session.window = window
          // 关闭系统窗口恢复：现场恢复由应用自身的快照体系负责（restoreWindows），
          // 系统恢复会在启动时额外重建上次的窗口（冷启动双击文件会凭空多出空窗口）
          window.isRestorable = false
          // 关窗即落盘本窗现场并注销（红钮关窗后 ⌘Q 时视图已销毁，无人接收）。
          // 闭包强捕获 session 是有意的：保证 willClose 那一刻 session 必存活可 flush；
          // 令牌在触发时/换挂时/Coordinator deinit 三条路径都会摘除，不构成泄漏
          accessor.observeClose(window: window) { [session, coordinator] in
            session.flush()
            coordinator.unregister(session)
          }
        }
      )
      .onAppear(perform: setUpWindow)
  }

  private func setUpWindow() {
    let isFirst = coordinator.register(session)
    session.coordinator = coordinator
    session.wireUp(recentsStore: recentsStore, favoritesStore: favoritesStore)
    // openWindow 只能在视图层取（环境值）：注入给路由中枢开新窗口
    coordinator.openNewWindow = { openWindow(id: WindowRootView.groupID) }
    // 新窗口领取初始任务（工作区 / 单文件 / 工作区+文件）；无任务则空态
    if let request = coordinator.takePendingRequest() {
      session.apply(request)
      return
    }
    guard isFirst else { return }
    // 首窗启动编排：冷启动由 Finder 外部打开唤起（队列里有待路由文件）→
    // 跳过现场恢复；否则恢复上次开着的全部工作区与独立文件窗口
    if !externalOpen.hasPendingExternalOpen {
      restoreWindows()
    }
    // Finder 直接打开文件（授权已建立、标签现场已恢复后才放行队列）
    wireExternalOpen()
    externalOpen.markReady()
  }

  /// 恢复上次开着的窗口：首个在本窗，其余各开一窗；独立文件经书签重建授权。
  /// 清单为空时以 nil 恢复：走「最后工作区 / v1 旧单书签」路径，并照常恢复标签现场。
  private func restoreWindows() {
    let windows = snapshotStore.windowsToRestore()
    guard let first = windows.first else {
      session.restoreWorkspace(rootPath: nil)
      return
    }
    session.apply(WindowCoordinator.restoreRequest(for: first))
    for window in windows.dropFirst() {
      coordinator.requestWindow(WindowCoordinator.restoreRequest(for: window))
    }
  }

  /// 外部打开接线（首窗一次，全部指向路由中枢而非具体窗口）
  private func wireExternalOpen() {
    externalOpen.openFileTab = { [coordinator] url in
      coordinator.handleExternalFile(url)
    }
    externalOpen.workspaceRootPaths = { [coordinator] in
      coordinator.windowInfos().compactMap(\.rootPath)
    }
    externalOpen.upgradeToWorkspace = { [coordinator] root, file in
      coordinator.upgradeExternalFileWindow(to: root, file: file)
    }
  }

  /// WindowGroup 的 scene id（openWindow 开同款窗口）
  static let groupID = "workspace"
}

/// 解析本视图所属的 NSWindow（SwiftUI 无窗口句柄 API；聚焦/列宽/关窗 flush 需要）
private struct WindowAccessor: NSViewRepresentable {
  let onResolve: (NSWindow, Coordinator) -> Void

  /// 持有关窗 observer 令牌：块观察者被 NotificationCenter 强持有，不摘除就连同
  /// 闭包捕获的整棵 WindowSession 对象图一起驻留（每关一窗泄漏一份，实测审查发现）
  @MainActor
  final class Coordinator {
    private var closeObserverToken: (any NSObjectProtocol)?

    func observeClose(window: NSWindow, handler: @escaping () -> Void) {
      removeCloseObserver()
      closeObserverToken = NotificationCenter.default.addObserver(
        forName: NSWindow.willCloseNotification,
        object: window,
        queue: .main
      ) { [weak self] _ in
        MainActor.assumeIsolated {
          handler()
          // 关窗通知一次性：触发即摘除，释放闭包捕获的 session
          self?.removeCloseObserver()
        }
      }
    }

    func removeCloseObserver() {
      if let token = closeObserverToken {
        NotificationCenter.default.removeObserver(token)
        closeObserverToken = nil
      }
    }

    deinit {
      if let token = closeObserverToken {
        NotificationCenter.default.removeObserver(token)
      }
    }
  }

  func makeCoordinator() -> Coordinator { Coordinator() }

  func makeNSView(context: Context) -> NSView {
    let view = NSView()
    let coordinator = context.coordinator
    DispatchQueue.main.async { [weak view] in
      if let window = view?.window {
        onResolve(window, coordinator)
      }
    }
    return view
  }

  func updateNSView(_ nsView: NSView, context: Context) {
    let coordinator = context.coordinator
    DispatchQueue.main.async { [weak nsView] in
      if let window = nsView?.window {
        onResolve(window, coordinator)
      }
    }
  }
}
