import Foundation
import os

/// 编辑器状态对象（开发规范 §3.2：macOS 13 兼容，采用 ObservableObject）。
/// 每个 Markdown 标签独立持有，文档身份与保存路径分离。
final class EditorStore: ObservableObject {
  let documentKey = UUID().uuidString
  @MainActor lazy var csvSession = CSVSession(store: self)

  private(set) var tableFile: TableFile?

  private static func readText(_ url: URL) throws -> String {
    try String(contentsOf: url, encoding: .utf8)
  }
  private static func documentText(_ raw: String, at url: URL) -> String {
    TableFile.accepts(url) ? raw : normalized(raw)
  }
  private static func forDisk(_ text: String, at url: URL, ending: String) -> String {
    TableFile.accepts(url) ? text : text.replacingOccurrences(of: "\n", with: ending)
  }

  @Published private(set) var loadGeneration = 0
  @Published private(set) var isLoading = false
  var readLiveText: ((@escaping (String?) -> Void) -> Void)?
  @Published var pendingFragment: String?
  private var lineEnding = "\n"
  private var saveRevision = 0
  private var writing = false
  private var disk = DiskBaseline(EditorStore.welcomeDocument)
  /// Only accessed on writeQueue. Consecutive writes can complete before the main queue drains.
  private final class DiskBaseline {
    var value: String
    init(_ value: String) { self.value = value }
  }

  func initializeBlankDraft() {
    lastPersistedText = ""
    text = ""
    stats = TextStatistics.of("")
  }

  func refreshFromKernel() async -> Bool {
    guard let readLiveText else { return !isLoading }
    let generation = loadGeneration
    let before = text
    let fetched = await withCheckedContinuation { continuation in
      readLiveText { continuation.resume(returning: $0) }
    }
    guard generation == loadGeneration, let fetched else { return false }
    if before == text && fetched != text { contentDidChange(fetched) }
    return true
  }

  func adoptSavedFile(_ url: URL) throws {
    let snapshot = text
    try Self.writeQueue.sync {
      if let tableFile { try tableFile.write(snapshot, to: url, copy: true) }
      else { try Self.forDisk(snapshot, at: url, ending: lineEnding).write(to: url, atomically: true, encoding: .utf8) }
    }
    saveRevision += 1
    writing = false
    disk = DiskBaseline(snapshot)
    currentFileURL = url
    trashedFileURL = nil
    hasUnsavedChanges = false
    lastPersistedText = snapshot
    hasReportedSaveFailure = false
    lastError = nil
    loadGeneration += 1
    if tableFile?.pages != nil { loadFile(url, encoding:tableFile?.encoding, reload:true) }
  }

  func replaceFromHost(_ source: String) {
    contentDidChange(source)
    loadGeneration += 1
  }

  static func normalized(_ source: String) -> String {
    source.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
  }

  /// 当前文档文本（内核变更实时同步到这里）
  @Published var text: String = EditorStore.welcomeDocument {
    didSet { scheduleStatsRefresh() }
  }
  /// 文本统计（FR-2.8：字数/字符/阅读时长，随内容更新；防抖 0.5s，见 scheduleStatsRefresh）
  @Published private(set) var stats: EditorStats = TextStatistics.of(EditorStore.welcomeDocument)
  /// 编辑模式
  @Published var mode: MarkdownEditorView.EditorMode = .wysiwyg
  /// 当前打开的磁盘文件（nil = 欢迎页草稿）
  @Published private(set) var currentFileURL: URL?
  /// 被移入废纸篓前的文件 URL（转草稿后据此识别「从废纸篓恢复」场景；成功载入后清空）
  private(set) var trashedFileURL: URL?
  /// 有尚未落盘的改动（工具栏橙点指示；自动保存通常 0.5s 内清除）
  @Published private(set) var hasUnsavedChanges = false
  /// 最近一次文件读写错误（视图据此弹 alert 后置回 nil；NFR-5：文件操作异常须用户可感知）
  @Published var lastError: String?
  /// 文档大纲（FR-2.6；内核随内容变更推送）
  @Published var outline: [Heading] = []
  /// 请求内核滚动到指定行（大纲跳转）；由 MarkdownEditorView 消费后清零
  @Published private(set) var pendingScrollLine: Int?
  /// AI 应用后改动行高亮（FR-AI.6）：[[起行, 止行]]（1 起、闭区间）；视图消费后清空
  @Published private(set) var pendingAIHighlight: [[Int]]?

  /// 内核命令请求（FR-AI.2 编辑器动作）：桥活在 MarkdownEditorView.Coordinator，
  /// Store 不持桥——沿 pendingScrollLine 同款模式经 @Published 队列送达活体视图
  enum KernelRequest {
    /// 光标处插入（空选区插入 / 有选区替换，内核 insertAtCursor 语义）
    case insertAtCursor(String)
    /// 替换选区（空选区拒绝，回调 false）
    case replaceSelection(String, (Bool) -> Void)
    /// 取当前选区文本（无选区回 ""；桥超时/未就绪回 nil）
    case fetchSelection((String?) -> Void)
    /// AI 写作提案应用（FR-AI.5）：整文替换为应用后文本，单事务入撤销栈
    case applyEdits(String, (Bool) -> Void)
  }

  /// 待内核消费的命令队列（MarkdownEditorView.updateNSView 逐条派发后清空）
  @Published private(set) var pendingKernelRequests: [KernelRequest] = []

  func enqueue(_ request: KernelRequest) {
    // 回调型请求包一次性外壳：视图派发、拆除兜底等多路径可能并发触发同一回调
    switch request {
    case .insertAtCursor:
      pendingKernelRequests.append(request)
    case .replaceSelection(let text, let completion):
      let box = OneShotCallback(completion)
      pendingKernelRequests.append(.replaceSelection(text, box.fire))
    case .fetchSelection(let completion):
      let box = OneShotCallback(completion)
      pendingKernelRequests.append(.fetchSelection(box.fire))
    case .applyEdits(let text, let completion):
      let box = OneShotCallback(completion)
      pendingKernelRequests.append(.applyEdits(text, box.fire))
    }
  }

  /// 一次性回调外壳（主线程约定：入队/派发/兜底全在主线程串行，无需锁）
  private final class OneShotCallback<T> {
    private var fired = false
    private let body: (T) -> Void
    init(_ body: @escaping (T) -> Void) { self.body = body }
    func fire(_ value: T) {
      guard !fired else { return }
      fired = true
      body(value)
    }
  }

  /// 活体内核视图是否在消费命令队列（无活体时回调型请求若照常入队永不被消费，
  /// 调用方（AI 上下文采集/替换选区）会永久悬挂——据此前端兜底立即失败回调）
  private(set) var kernelConsumerAlive = false

  /// 内核视图挂载/拆除上报（MarkdownEditorView make/dismantle 经视图回调传到这里）
  func setKernelConsumerAlive(_ alive: Bool) {
    kernelConsumerAlive = alive
    guard !alive else { return }
    // 异步清队列：dismantle 紧邻 SwiftUI 更新事务，避免在敏感窗口期写 @Published
    DispatchQueue.main.async { [weak self] in
      guard let self, !self.pendingKernelRequests.isEmpty else { return }
      let pending = self.pendingKernelRequests
      self.pendingKernelRequests = []
      for request in pending {
        switch request {
        case .fetchSelection(let completion): completion(nil)
        case .replaceSelection(_, let completion): completion(false)
        case .applyEdits(_, let completion): completion(false)
        case .insertAtCursor: break
        }
      }
    }
  }

  /// 取当前选区（AI 助手上下文采集用）
  func fetchSelection(_ completion: @escaping (String?) -> Void) {
    guard kernelConsumerAlive else { return completion(nil) }
    enqueue(.fetchSelection(completion))
  }

  /// 替换选区（AI 助手回复动作；空选区内核显式拒绝，回调 false）
  func replaceSelection(_ text: String, completion: @escaping (Bool) -> Void) {
    guard kernelConsumerAlive else { return completion(false) }
    enqueue(.replaceSelection(text, completion))
  }

  /// AI 写作提案应用（FR-AI.5）：整文替换（单事务入撤销栈）；内核不活/失败回调 false，
  /// 调用方（AIChangeApplier）据此走「内存应用 + 直接落盘」回退。
  /// 失败回调异步派发：同步回调会让 apply 全链路在调用方栈内一气跑完，
  /// 后续 @Published 写入与视图事务重入（2026-08-19 卡死现场之一）
  func applyEdits(_ newText: String, completion: @escaping (Bool) -> Void) {
    guard kernelConsumerAlive else {
      DispatchQueue.main.async { completion(false) }
      return
    }
    enqueue(.applyEdits(newText, completion))
  }

  /// MarkdownEditorView 消费队列后调用（异步清空，避免视图更新途中改 @Published）
  func didHandleKernelRequests() {
    pendingKernelRequests = []
  }

  /// 最近一次与磁盘一致的文本（识别 setContent 回显，避免无意义写盘）
  private var lastPersistedText: String = EditorStore.welcomeDocument
  /// 防抖中的保存任务
  private var pendingSave: DispatchWorkItem?
  /// 自动保存持续失败只提示一次（内容每变一次都会重试失败），写盘恢复后复位
  private var hasReportedSaveFailure = false
  /// 统计防抖器（计算在后台串行队列执行，见 scheduleStatsRefresh）
  private let statsDebouncer = Debouncer(interval: 0.5, queue: EditorStore.statsQueue)
  /// 文件加载代际号：加载完成前用户切走/再次 loadFile 时丢弃过期结果（PDFReaderView loadToken 同款先例）
  private var loadToken = 0
  /// 在途加载的目标（加载完成前 fileWasTrashed / fileDidMove 等场景据此识别并干预）
  private var inflightLoadURL: URL?

  /// 自动保存防抖间隔（FR-2.7：停止输入 0.5s 后落盘）
  private static let autosaveDelay: TimeInterval = 0.5
  /// 文本统计后台串行队列（计算结果按调度顺序回主线程落地，保证收敛到最新文本）
  private static let statsQueue = DispatchQueue(label: "markpdf.editor.stats")
  /// 写盘后台串行队列（全局共享：写按发出顺序执行，同一文件后写覆盖先写）
  private static let writeQueue = DispatchQueue(label: "markpdf.editor.save")

  /// 打开磁盘上的 Markdown 文件（FR-1.1）；切换前先把旧文件的挂起改动写盘。
  /// 后台读盘 + 主线程应用（主线程不做同步 IO）；代际号防止过期结果覆盖新状态。
  func loadFile(_ url: URL, encoding: TableEncoding? = nil, reload: Bool = false) {
    guard (url != currentFileURL || reload), url != inflightLoadURL, !reload || !hasUnsavedChanges else { return }
    flushPendingSave()
    loadToken += 1
    let token = loadToken
    inflightLoadURL = url
    isLoading = true
    DispatchQueue.global(qos: .userInitiated).async { [weak self] in
      let result = Result { () throws -> (String, TableFile?) in
        if TableFile.accepts(url) {
          let file = try TableFile(url, override: encoding)
          return (file.initial, file)
        }
        return (try Self.readText(url), nil)
      }
      DispatchQueue.main.async { [weak self] in
        guard let self, token == self.loadToken else { return }
        self.inflightLoadURL = nil
        self.isLoading = false
        switch result {
        case .success(let (raw, file)):
          if self.currentFileURL == url, let previous=self.tableFile,
            previous.stamp.identity==file?.stamp.identity,
            previous.protected || previous.stamp != file?.stamp {
            file?.protect()
          }
          self.tableFile = file
          let content = Self.documentText(raw, at: url)
          self.lastError = nil
          self.lineEnding = raw.contains("\r\n") ? "\r\n" : (raw.contains("\r") ? "\r" : "\n")
          self.disk = DiskBaseline(content)
          self.loadGeneration += 1
          self.currentFileURL = url
          self.trashedFileURL = nil
          self.lastPersistedText = content
          self.hasUnsavedChanges = false
          self.text = content
          if let draft = file?.pages?.recovered, file?.readonly == false {
            self.text = draft
            self.hasUnsavedChanges = true
            self.lastError = "已恢复本地表格草稿。按 ⌘S 写入原文件。"
          }
          Logger.editor.info("已打开文件: \(url.lastPathComponent, privacy: .public)")
        case .failure(let error):
          Logger.editor.error("读取文件失败 \(url.path, privacy: .public): \(error.localizedDescription, privacy: .public)")
          self.lastError = String(localized: "无法打开「\(url.lastPathComponent)」：\(error.localizedDescription)")
        }
      }
    }
  }

  /// 大纲跳转请求（FR-2.6）：由 MarkdownEditorView 消费
  func scrollTo(line: Int) {
    pendingScrollLine = line
  }

  /// AI 应用后：高亮改动行并滚到首个改动（FR-AI.6；继续输入即淡出）。
  /// 延迟到下一 runloop：本方法常在 apply 链路内被同步调用，立即写 @Published
  /// 会与 SwiftUI 更新事务重入卡死（2026-08-19 采样实锤主线程停在 setter）
  func highlightAIChanges(_ lineRanges: [[Int]], scrollTo firstLine: Int?) {
    DispatchQueue.main.async { [weak self] in
      guard let self else { return }
      self.pendingAIHighlight = lineRanges.isEmpty ? nil : lineRanges
      if let firstLine { self.pendingScrollLine = firstLine }
    }
  }

  /// 内核已消费滚动请求
  func didHandleScroll() {
    pendingScrollLine = nil
  }

  /// 内核已消费高亮请求
  func didHandleAIHighlight() {
    pendingAIHighlight = nil
  }

  /// 光标行变化回调（FR-1.6 编辑位置记忆；参数为文件 URL 与 1 起行号）
  var onCursorLineChange: ((URL, Int) -> Void)?

  /// 光标当前行（1 起；大纲面板当前节高亮跟随）
  @Published private(set) var currentLine = 0

  /// 内核光标上报入口（防抖已由内核完成）
  func cursorDidMove(to line: Int) {
    currentLine = line
    guard let url = currentFileURL else { return }
    onCursorLineChange?(url, line)
  }

  /// 打开的文件被重命名/移动：跟随更新标识（FR-1.2）；
  /// 移动可能触发磁盘链接修正（FR-2.5），磁盘与上次落盘不一致时以磁盘为准重载
  ///（重命名无磁盘变化，不影响未落盘编辑）。重读走后台，主线程只做状态收口。
  func fileDidMove(from oldURL: URL, to newURL: URL) {
    // 在途加载的目标是旧路径：结果已过期，作废并改从新路径重新加载
    //（加载未落地，本文件尚无未保存编辑可丢；旧文件的挂起改动由 loadFile 内 flush 保住）
    if inflightLoadURL == oldURL {
      inflightLoadURL = nil
      loadFile(newURL)
      return
    }
    guard currentFileURL == oldURL else { return }
    currentFileURL = newURL
    if let tableFile {
      tableFile.pages?.relocate(newURL)
      return
    }
    loadToken += 1
    let token = loadToken
    // 挂起的自动保存立即取消：磁盘移动已完成，0.5s 防抖若在后台重读落地前触发，
    // 会对已消失的旧路径误走「文件消失→转草稿」守卫
    pendingSave?.cancel()
    pendingSave = nil
    DispatchQueue.global(qos: .userInitiated).async { [weak self] in
      guard let raw = try? Self.readText(newURL) else { return }
      let disk = Self.documentText(raw, at: newURL)
      DispatchQueue.main.async { [weak self] in
        // 重读落地前状态可能已被后续操作（再次移动/切换文件/新改动落盘）改写，逐项校验
        guard let self, token == self.loadToken, self.currentFileURL == newURL else { return }
        if disk == self.lastPersistedText {
          if self.hasUnsavedChanges { self.scheduleAutosave() }
          return
        }
        if self.hasUnsavedChanges && newURL.pathExtension.lowercased() == "csv" {
          self.scheduleAutosave() // Keep the old baseline so an external edit triggers the conflict gate.
          return
        }
        self.disk = DiskBaseline(disk)
        self.loadGeneration += 1
        self.pendingSave?.cancel()
        self.pendingSave = nil
        if self.hasUnsavedChanges {
          // 用户有未落盘编辑（0.5s 防抖窗口内移动了文件）：内存为准，绝不用磁盘覆盖。
          // 磁盘比上次落盘新是因为移动触发的相对图片链接修正（FR-2.5）——把同一修正
          // 应用到内存文本（用户输入与链接修正都保住），随即落盘到新路径
          self.text = MarkdownImageLinkRewriter.rewrite(
            markdown: self.text,
            fromOldDir: oldURL.deletingLastPathComponent(),
            toNewDir: newURL.deletingLastPathComponent()
          )
          self.saveNowIfNeeded()
          return
        }
        self.lastPersistedText = disk
        self.text = disk
        self.hasUnsavedChanges = false
      }
    }
  }

  /// 打开的文件被移入废纸篓：转为草稿态、停止自动保存（内容保留在编辑器与废纸篓）。
  /// 草稿无落盘目标：取消挂起的自动保存并清掉未保存标记（否则橙点常亮不灭）；
  /// 记下原路径，文件从废纸篓放回原位后重新点击时由 TabGroup 触发重载
  func fileWasTrashed(_ url: URL) {
    guard currentFileURL == url || inflightLoadURL == url else { return }
    // 作废在途加载（若有），避免加载完成后把已入废纸篓的文件重新认作当前文件
    loadToken += 1
    inflightLoadURL = nil
    isLoading = false
    currentFileURL = nil
    trashedFileURL = url
    pendingSave?.cancel()
    pendingSave = nil
    hasUnsavedChanges = false
  }

  /// 内核内容变更入口：更新文本并按需调度自动保存（FR-2.7）
  func contentDidChange(_ newText: String) {
    guard tableFile?.readonly != true else { return }
    text = newText
    // setContent 回显（与磁盘一致）不算改动
    guard writing || newText != lastPersistedText else {
      tableFile?.pages?.remember("")
      pendingSave?.cancel()
      pendingSave = nil
      hasUnsavedChanges = false
      return
    }
    hasUnsavedChanges = true
    scheduleAutosave()
  }

  /// 立即写入挂起的改动（切换文件 / ⌘S / 应用退出前调用）。
  /// 屏障等待写盘队列排空：返回时改动确已落盘（退出/关标签兜底语义与同步写盘一致）
  @discardableResult
  func flushPendingSave() -> Bool {
    if savingTable { return false }
    if tableFile?.pages != nil,hasUnsavedChanges { return false }
    pendingSave?.cancel()
    pendingSave = nil
    saveNowIfNeeded(blocking: true)
    return !hasUnsavedChanges
  }

  @Published private(set) var savingTable = false
  @MainActor func saveDocument() async -> Bool {
    guard let pages = tableFile?.pages, let url = currentFileURL, hasUnsavedChanges else { return flushPendingSave() }
    if savingTable {
      while savingTable { try? await Task.sleep(for: .milliseconds(50)) }
      return !hasUnsavedChanges
    }
    savingTable = true
    defer { savingTable = false }
    saveNowIfNeeded()
    while writing {
      csvSession.command("progress",text:String(pages.progress))
      try? await Task.sleep(for:.milliseconds(50))
    }
    csvSession.command("saved")
    if !hasUnsavedChanges { loadFile(url,encoding:tableFile?.encoding,reload:true) }
    return !hasUnsavedChanges
  }

  // MARK: - 自动保存（FR-2.7）

  private func scheduleAutosave() {
    pendingSave?.cancel()
    if let pages = tableFile?.pages {
      pages.remember(text)
      return
    }
    let item = DispatchWorkItem { [weak self] in
      self?.pendingSave = nil
      self?.saveNowIfNeeded()
    }
    pendingSave = item
    DispatchQueue.main.asyncAfter(deadline: .now() + Self.autosaveDelay, execute: item)
  }

  /// Compare against the last successful write, including saves whose UI callback is pending.
  private func saveNowIfNeeded(blocking: Bool = false) {
    guard hasUnsavedChanges, let url = currentFileURL else { return }
    let snapshot = text
    let baseline = disk
    let ending = lineEnding
    saveRevision += 1
    let revision = saveRevision
    writing = true
    enum Outcome { case saved, missing, failed(String) }
    let file = tableFile
    let write: () -> Outcome = {
      guard FileManager.default.fileExists(atPath: url.path) else { return .missing }
      do {
        if let file {
          try file.write(snapshot, to: url)
          baseline.value = snapshot
          return .saved
        }
        let current = Self.documentText(try Self.readText(url), at: url)
        guard current == baseline.value || current == snapshot else {
          return .failed(String(localized: "文件已被其他程序修改。已保留编辑内容，请另存副本或检查磁盘版本。"))
        }
        if current != snapshot {
          try Self.forDisk(snapshot, at: url, ending: ending)
            .write(to: url, atomically: true, encoding: .utf8)
        }
        baseline.value = snapshot
        return .saved
      } catch { return .failed(error.localizedDescription) }
    }
    let finish: (Outcome) -> Void = { [weak self] outcome in
      guard let self, self.saveRevision == revision, self.currentFileURL == url else { return }
      self.writing = false
      switch outcome {
      case .saved:
        self.lastError = nil
        self.lastPersistedText = snapshot
        self.hasUnsavedChanges = self.text != snapshot
        self.hasReportedSaveFailure = false
        if self.hasUnsavedChanges { self.scheduleAutosave() }
      case .missing:
        self.fileWasTrashed(url)
        self.hasUnsavedChanges = true
      case .failed(let reason):
        self.hasUnsavedChanges = true
        if !self.hasReportedSaveFailure {
          self.hasReportedSaveFailure = true
          self.lastError = String(localized: "自动保存失败「\(url.lastPathComponent)」：\(reason)")
        }
      }
    }
    if blocking {
      finish(Self.writeQueue.sync(execute: write))
    } else {
      Self.writeQueue.async {
        let result = write()
        DispatchQueue.main.async { finish(result) }
      }
    }
  }

  // MARK: - 文本统计（FR-2.8）

  /// 统计防抖：击键路径不再逐键 O(n) 全量扫描；停止输入 0.5s 后在后台串行队列计算、
  /// 回主线程应用。串行队列保证结果按调度顺序落地——连续变更时只有最后一次变更的
  /// 快照会算到底（先前挂起项被防抖取消；已在算的过期结果随后也会被最新结果覆盖），
  /// 最终值必收敛到最新文本（防抖只影响刷新时机，不影响统计口径）。
  private func scheduleStatsRefresh() {
    guard tableFile == nil else { return }
    let snapshot = text
    statsDebouncer.schedule { [weak self] in
      let result = TextStatistics.of(snapshot)
      DispatchQueue.main.async { [weak self] in
        self?.stats = result
      }
    }
  }

  deinit {
    pendingSave?.cancel()
    statsDebouncer.cancel()
  }

  /// 欢迎文档（按界面语言选择；大段内容不进 catalog，双语两份字面量）。
  /// 语言重启后生效，启动时读一次持久化键即可（与 SettingsStore.effectiveWebLocale 同口径）
  static var welcomeDocument: String {
    SettingsStore.launchWebLocale == "zh" ? welcomeDocumentZH : welcomeDocumentEN
  }

  static let welcomeDocumentZH = """
    # 欢迎使用 MarkPDF Studio

    按 **⌘O** 打开一个文件夹作为工作区；在左侧文件树中点击 `.md` 文件即可编辑，PDF 与图片可直接预览。

    编辑会**自动保存**：停止输入 0.5 秒后写回磁盘（原子写入）；文件名旁的橙点表示有未落盘改动。

    这是运行在 **WKWebView** 里的 CodeMirror 6 内核。光标进入某一行，它会显示源码；移开即渲染。

    - 支持 **加粗**、*斜体*、~~删除线~~、`行内代码`
    - 支持 [链接](https://github.com/whyluna/markpdf-studio)、引用、任务列表
    - 右上角可切换 所见即所得 / 源码 / 阅读 三种模式

    ```swift
    // 代码块语法高亮
    let bridge = WebBridge()
    bridge.notify(.setContent, payload: ["text": text])
    ```

    - [x] 内核嵌入 App
    - [x] 文件树打开真实文档（FR-1.1）
    - [x] 自动保存：停止输入 0.5 秒后落盘（FR-2.7）

    > 明暗主题跟随系统外观自动切换。
    """

  static let welcomeDocumentEN = """
    # Welcome to MarkPDF Studio

    Press **⌘O** to open a folder as your workspace. Click a `.md` file in the file tree to edit it; PDFs and images open as previews.

    Edits are **auto-saved**: written to disk 0.5s after you stop typing (atomic writes). An orange dot next to the file name means unsaved changes.

    This is a CodeMirror 6 engine running inside **WKWebView**. Move the cursor into a line to see its source; move away and it renders.

    - Supports **bold**, *italic*, ~~strikethrough~~, `inline code`
    - Supports [links](https://github.com/whyluna/markpdf-studio), quotes, and task lists
    - Switch between WYSIWYG / Source / Reading modes in the top-right corner

    ```swift
    // Syntax-highlighted code block
    let bridge = WebBridge()
    bridge.notify(.setContent, payload: ["text": text])
    ```

    - [x] Engine embedded in the app
    - [x] File tree opens real documents (FR-1.1)
    - [x] Auto-save: flushed 0.5s after typing stops (FR-2.7)

    > Light/dark theme follows the system appearance.
    """
}
