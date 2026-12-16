import PDFKit
import XCTest

@testable import MarkPDF

/// FR-4.4 颜色系统单测：各类型默认色、最近用色按类型独立记忆、UserDefaults 持久化
@MainActor
final class PDFAnnotationStoreTests: XCTestCase {
  private var suiteName: String!
  private var defaults: UserDefaults!

  override func setUpWithError() throws {
    // 固定 suite 名 + 用前清场：避免 UUID 随机名在磁盘堆积 plist
    suiteName = "PDFAnnotationStoreTests"
    defaults = UserDefaults(suiteName: suiteName)
    defaults.removePersistentDomain(forName: suiteName)
  }

  override func tearDownWithError() throws {
    removeTestDefaultsSuite(suiteName, using: defaults)
  }

  private func makeStore() -> PDFAnnotationStore {
    PDFAnnotationStore(writer: LiveAnnotationWriter(), defaults: defaults)
  }

  func testDefaultColorsWhenNothingPersisted() {
    let store = makeStore()
    XCTAssertEqual(store.colorsByKind[.highlight], .yellow)
    XCTAssertEqual(store.colorsByKind[.underline], .blue)
    XCTAssertEqual(store.colorsByKind[.strikeOut], .red)
    XCTAssertEqual(store.paletteKind, .highlight)
  }

  func testRememberIsPerKind() {
    let store = makeStore()
    store.remember(color: .red, for: .highlight)
    XCTAssertEqual(store.colorsByKind[.highlight], .red)
    // 其他类型保持自己的默认色
    XCTAssertEqual(store.colorsByKind[.underline], .blue)
    XCTAssertEqual(store.colorsByKind[.strikeOut], .red)
  }

  func testRememberedColorPersistsAcrossInstances() {
    makeStore().remember(color: .green, for: .underline)
    let reloaded = makeStore()
    XCTAssertEqual(reloaded.colorsByKind[.underline], .green)
    // 未改动的类型仍是默认色
    XCTAssertEqual(reloaded.colorsByKind[.highlight], .yellow)
  }

  func testCorruptPersistedValueFallsBackToDefault() {
    defaults.set("not-a-color", forKey: "annotationColor.highlight")
    XCTAssertEqual(makeStore().colorsByKind[.highlight], .yellow)
  }

  // MARK: - 写回失败上报（NFR-5）

  /// 构造一页空白 PDF（NSImage 需含真实位图内容，否则 PDFPage 拒绝）
  private func makePDFDocument() -> PDFDocument {
    let rep = NSBitmapImageRep(
      bitmapDataPlanes: nil,
      pixelsWide: 100,
      pixelsHigh: 100,
      bitsPerSample: 8,
      samplesPerPixel: 4,
      hasAlpha: true,
      isPlanar: false,
      colorSpaceName: .deviceRGB,
      bytesPerRow: 0,
      bitsPerPixel: 0
    )!
    let image = NSImage(size: NSSize(width: 100, height: 100))
    image.addRepresentation(rep)
    let doc = PDFDocument()
    doc.insert(PDFPage(image: image)!, at: 0)
    return doc
  }

  func testRejectedCommentRollsBackAllLinesAndRefreshesOverlayAndList() throws {
    let (dir, url, doc) = try makePDFFixture()
    defer { try? FileManager.default.removeItem(at: dir) }
    let page = try XCTUnwrap(doc.page(at: 0))
    let existing = makeHighlight()
    page.addAnnotation(existing)
    let store = makeStore()
    store.attach(document: doc, url: url)
    let id = UUID().uuidString
    let marker = PDFAnnotation(bounds: existing.bounds, forType: .text, withProperties: nil)
    let parts = [marker, makeHighlight(), makeHighlight()]
    var redraw: PDFAnnotationStore.Rollback?
    let subscription = store.didRollback.sink { redraw = $0 }
    defer { subscription.cancel() }
    for part in parts {
      part.userName = id
      store.add(part, to: page)
    }
    store.update(marker) { $0.contents = "draft" }
    XCTAssertEqual(store.annotationItems().count, 2)
    try FileManager.default.removeItem(at: url)
    store.flushPendingWrites(blocking: true)
    XCTAssertEqual(redraw?.pages, [page])
    XCTAssertEqual(redraw?.affected, Set(parts.map(ObjectIdentifier.init)))
    XCTAssertEqual(page.annotations, [existing])
    XCTAssertEqual(store.annotationItemsSnapshot.count, 1)
    XCTAssertFalse(store.hasUnsavedChanges)
    XCTAssertNotNil(store.lastError)
    store.lastError = nil
    store.flushPendingWrites(blocking: true)
    XCTAssertNil(store.lastError)
  }

  func testRejectedUpdateAndDeletionRestoreSavedValuesAndObjectIdentity() throws {
    let (dir, url, doc) = try makePDFFixture()
    defer { try? FileManager.default.removeItem(at: dir) }
    let page = try XCTUnwrap(doc.page(at: 0))
    let store = makeStore()
    store.attach(document: doc, url: url)
    let existing = makeHighlight()
    existing.contents = "original"
    existing.color = .blue
    store.add(existing, to: page)
    store.flushPendingWrites(blocking: true)
    XCTAssertNil(store.lastError)
    store.update(existing) { $0.contents = "renamed" }
    store.update(existing) { $0.color = .green }
    store.remove(existing, from: page)
    try FileManager.default.removeItem(at: url)
    store.flushPendingWrites(blocking: true)
    XCTAssertTrue(page.annotations.first === existing)
    XCTAssertEqual(existing.color, .blue)
    XCTAssertEqual(existing.contents, "original")
    XCTAssertEqual(store.annotationItemsSnapshot.first?.name, "original")
  }

  func testLateFailureRollsBackOriginalPaneOnly() async throws {
    let (dir, url, doc) = try makePDFFixture()
    defer { try? FileManager.default.removeItem(at: dir) }
    let other = makePDFDocument()
    let otherURL = dir.appendingPathComponent("other.pdf")
    XCTAssertTrue(other.write(to: otherURL))
    let store = makeStore()
    store.attach(document: doc, url: url)
    let first = try XCTUnwrap(doc.page(at: 0))
    let second = try XCTUnwrap(other.page(at: 0))
    try FileManager.default.removeItem(at: url)
    store.add(makeHighlight(), to: first)
    store.attach(document: other, url: otherURL)
    let valid = makeHighlight()
    store.add(valid, to: second)
    for _ in 0..<100 where store.lastError == nil { try await Task.sleep(for: .milliseconds(10)) }
    XCTAssertNotNil(store.lastError)
    XCTAssertTrue(first.annotations.isEmpty)
    XCTAssertTrue(second.annotations.first === valid)
    XCTAssertTrue(store.hasUnsavedChanges)
    store.flushPendingWrites(blocking: true)
    XCTAssertEqual(PDFDocument(url: otherURL)?.page(at: 0)?.annotations.count, 1)
  }

  func testFailureWhileAnotherEditIsPendingKeepsTheUnrelatedEdit() async throws {
    let (dir, url, doc) = try makePDFFixture()
    defer { try? FileManager.default.removeItem(at: dir) }
    let page = try XCTUnwrap(doc.page(at: 0))
    let store = makeStore()
    store.attach(document: doc, url: url)
    try FileManager.default.removeItem(at: url)
    store.add(makeHighlight(), to: page)
    store.flushPendingWrites()
    let later = makeHighlight()
    store.add(later, to: page)
    for _ in 0..<100 where store.lastError == nil { try await Task.sleep(for: .milliseconds(10)) }
    XCTAssertNotNil(store.lastError)
    XCTAssertEqual(page.annotations, [later])
    XCTAssertTrue(store.hasUnsavedChanges)
    XCTAssertTrue(makePDFDocument().write(to: url))
    store.flushPendingWrites(blocking: true)
    XCTAssertEqual(PDFDocument(url: url)?.page(at: 0)?.annotations.count, 1)
  }

  func testSnapshotFailureRestoresOriginalsWithoutCallingCommit() throws {
    struct FailingWriter: AnnotationWriter {
      func snapshot(document: PDFDocument) throws -> [SidecarAnnotationStorage.Entry] {
        throw AnnotationWriteError.writeFailed
      }
      func commit(_ entries: [SidecarAnnotationStorage.Entry], to url: URL) throws { XCTFail() }
    }
    let (dir, url, doc) = try makePDFFixture()
    defer { try? FileManager.default.removeItem(at: dir) }
    let store = PDFAnnotationStore(writer: FailingWriter(), defaults: defaults)
    let page = try XCTUnwrap(doc.page(at: 0))
    store.attach(document: doc, url: url)
    store.add(makeHighlight(), to: page)
    store.flushPendingWrites()
    XCTAssertTrue(page.annotations.isEmpty)
    XCTAssertNotNil(store.lastError)
    XCTAssertFalse(store.hasUnsavedChanges)
  }

  /// 写回失败必须经 lastError 上报；持续失败只提示一次，写回恢复后复位
  func testWriteBackFailureReportsOnceAndRecovers() throws {
    let dir = FileManager.default.temporaryDirectory
      .appendingPathComponent("PDFAnnotationStoreTests-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    let url = dir.appendingPathComponent("a.pdf")
    let doc = makePDFDocument()
    XCTAssertTrue(doc.write(to: url))

    let store = makeStore()
    store.attach(document: doc, url: url)
    XCTAssertNil(store.lastError)

    // 原文件消失 → 首次写回创建 .bak 失败 → 上报
    try FileManager.default.removeItem(at: url)
    store.markDirty()
    store.flushPendingWrites(blocking: true)
    XCTAssertNotNil(store.lastError, "写回失败必须上报")

    // 持续失败不重复上报（每次标注变更都会重试，防弹窗轰炸）
    store.lastError = nil
    store.markDirty()
    store.flushPendingWrites(blocking: true)
    XCTAssertNil(store.lastError, "持续失败只提示一次")

    // 写回恢复成功后复位；再次失败会再次上报
    XCTAssertTrue(doc.write(to: url))
    store.markDirty()
    store.flushPendingWrites(blocking: true)
    XCTAssertFalse(store.hasUnsavedChanges, "恢复后应写回成功")
    try FileManager.default.removeItem(at: url)
    try FileManager.default.removeItem(at: url.appendingPathExtension("bak"))
    store.markDirty()
    store.flushPendingWrites(blocking: true)
    XCTAssertNotNil(store.lastError, "恢复后再失败应再次上报")
  }

  // MARK: - FR-7.4 审查修复：权限不足提示附补救引导

  /// 权限错误识别（裸开工作区外 PDF 时同目录新建 .bak/.tmp/.json 必 EPERM）
  func testIsPermissionError() {
    XCTAssertTrue(PDFAnnotationStore.isPermissionError(
      NSError(domain: NSCocoaErrorDomain, code: NSFileReadNoPermissionError)))
    XCTAssertTrue(PDFAnnotationStore.isPermissionError(
      NSError(domain: NSCocoaErrorDomain, code: NSFileWriteNoPermissionError)))
    XCTAssertTrue(PDFAnnotationStore.isPermissionError(
      NSError(domain: NSPOSIXErrorDomain, code: Int(EPERM))))
    XCTAssertTrue(PDFAnnotationStore.isPermissionError(
      NSError(domain: NSPOSIXErrorDomain, code: Int(EACCES))))
    // POSIX 原因包在 underlying error 里也算
    XCTAssertTrue(PDFAnnotationStore.isPermissionError(
      NSError(
        domain: NSCocoaErrorDomain, code: NSFileWriteUnknownError,
        userInfo: [NSUnderlyingErrorKey: NSError(domain: NSPOSIXErrorDomain, code: Int(EACCES))])))
    XCTAssertFalse(PDFAnnotationStore.isPermissionError(
      NSError(domain: NSCocoaErrorDomain, code: NSFileNoSuchFileError)))
    XCTAssertFalse(PDFAnnotationStore.isPermissionError(AnnotationWriteError.writeFailed))
  }

  /// 权限不足写回失败（只读目录下无法新建 .bak，模拟裸开工作区外文件的沙盒 EPERM）：
  /// 提示须附「设为工作区」补救引导
  func testPermissionWriteFailureGuidesSetWorkspace() throws {
    let (dir, url, doc) = try makePDFFixture()
    defer {
      // 先恢复可写再清理（只读目录删不动）
      try? FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: dir.path)
      try? FileManager.default.removeItem(at: dir)
    }
    try FileManager.default.setAttributes([.posixPermissions: 0o555], ofItemAtPath: dir.path)

    let store = makeStore()
    store.attach(document: doc, url: url)
    store.markDirty()
    store.flushPendingWrites(blocking: true)

    let error = try XCTUnwrap(store.lastError, "写回失败必须上报")
    XCTAssertTrue(error.contains("设为工作区"), "权限不足须附补救引导，实际: \(error)")
  }

  /// 非权限错误（原文件丢失）：沿用原提示，不附工作区引导
  func testNonPermissionWriteFailureKeepsOriginalMessage() throws {
    let (dir, url, doc) = try makePDFFixture()
    defer { try? FileManager.default.removeItem(at: dir) }
    try FileManager.default.removeItem(at: url)

    let store = makeStore()
    store.attach(document: doc, url: url)
    store.markDirty()
    store.flushPendingWrites(blocking: true)

    let error = try XCTUnwrap(store.lastError, "写回失败必须上报")
    XCTAssertFalse(error.contains("设为工作区"), "非权限错误不应附工作区引导，实际: \(error)")
  }

  // MARK: - 防抖窗口内 flush 写回（Bug C1 回归）

  /// 建临时目录 + 落盘一页 PDF，返回 (目录, 文件 URL, 文档)
  private func makePDFFixture() throws -> (URL, URL, PDFDocument) {
    let dir = FileManager.default.temporaryDirectory
      .appendingPathComponent("PDFAnnotationStoreTests-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    let url = dir.appendingPathComponent("a.pdf")
    let doc = makePDFDocument()
    XCTAssertTrue(doc.write(to: url))
    return (dir, url, doc)
  }

  private func makeHighlight() -> PDFAnnotation {
    PDFAnnotation(
      bounds: CGRect(x: 10, y: 10, width: 40, height: 20),
      forType: .highlight, withProperties: nil)
  }

  /// 切档/关窗路径依赖：标注变更后未过 500ms 防抖期即 flushPendingWrites，
  /// 写回必须立即执行（此前仅靠防抖触发，视图清空 document 后弱引用失效会静默丢失）
  func testFlushPendingWritesWithinDebounceWindow() throws {
    let (dir, url, doc) = try makePDFFixture()
    defer { try? FileManager.default.removeItem(at: dir) }

    let store = makeStore()
    store.attach(document: doc, url: url)
    store.add(makeHighlight(), to: doc.page(at: 0)!)
    XCTAssertTrue(store.hasUnsavedChanges, "变更后应处于待写回状态（防抖窗口内）")

    store.flushPendingWrites(blocking: true)
    XCTAssertFalse(store.hasUnsavedChanges, "flush 后不应有未写回改动")
    XCTAssertNil(store.lastError)
    XCTAssertTrue(
      FileManager.default.fileExists(atPath: url.appendingPathExtension("bak").path),
      "flush 必须立即执行写回（.bak 在首次写回前创建）")
  }

  /// 切换只读模式前先落盘挂起改动（Bug C1 同类）：否则变更会被写进新目的地
  func testSetSidecarModeFlushesPendingWritesBeforeSwitch() throws {
    let (dir, url, doc) = try makePDFFixture()
    defer { try? FileManager.default.removeItem(at: dir) }

    let store = makeStore()
    store.attach(document: doc, url: url)
    store.add(makeHighlight(), to: doc.page(at: 0)!)

    store.setSidecarMode(true)
    XCTAssertTrue(store.isSidecarMode)
    XCTAssertFalse(store.hasUnsavedChanges, "切换写回通道前必须落盘挂起改动")
    // flush 默认把已定格快照交给后台串行队列；等待实际文件提交完成再断言，
    // 避免机器负载较高时在队列开始前就清理 fixture，造成时序型误报。
    let backupURL = url.appendingPathExtension("bak")
    let backupWritten = expectation(
      for: NSPredicate { _, _ in
        FileManager.default.fileExists(atPath: backupURL.path)
      },
      evaluatedWith: nil
    )
    wait(for: [backupWritten], timeout: 2)
    XCTAssertTrue(
      FileManager.default.fileExists(atPath: backupURL.path),
      "挂起改动应由切换前定格的 PDF 写回任务提交到本体")
  }

  // MARK: - 分栏焦点切换 attach（Bug 回归：共享 Store 把 A 窗标注写进 B 文档）

  /// attach 替换目标前必须先落盘旧文档的挂起改动：分栏双 PDF 焦点在 A/B 间切换时，
  /// A 的标注改动必须写回 A 的文件，不能随 store 指向切换写进 B 或静默丢失
  func testAttachFlushesPendingWritesOfPreviousDocument() throws {
    let dir = FileManager.default.temporaryDirectory
      .appendingPathComponent("PDFAnnotationStoreTests-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    let urlA = dir.appendingPathComponent("a.pdf")
    let urlB = dir.appendingPathComponent("b.pdf")
    let docA = makePDFDocument()
    let docB = makePDFDocument()
    XCTAssertTrue(docA.write(to: urlA))
    XCTAssertTrue(docB.write(to: urlB))

    let store = makeStore()
    store.attach(document: docA, url: urlA)
    store.add(makeHighlight(), to: docA.page(at: 0)!)
    XCTAssertTrue(store.hasUnsavedChanges, "变更后应处于待写回状态（防抖窗口内）")

    // 焦点切到 B：attach 替换目标前 flush A（非阻塞，后台串行队列有序提交）
    store.attach(document: docB, url: urlB)
    XCTAssertEqual(store.currentFileURL, urlB)
    XCTAssertFalse(store.hasUnsavedChanges, "attach 替换目标前必须落盘旧文档的挂起改动")
    XCTAssertTrue(waitForAnnotations(on: urlA, count: 1), "A 的挂起标注必须写回 A 的文件")
    XCTAssertFalse(
      FileManager.default.fileExists(atPath: urlB.appendingPathExtension("bak").path),
      "B 无任何改动，不应被写回")
  }

  /// 轮询等待后台写回落地（attach 内嵌 flush 为非阻塞，commit 在后台串行队列执行）
  private func waitForAnnotations(on url: URL, count: Int, timeout: TimeInterval = 3) -> Bool {
    let deadline = Date().addingTimeInterval(timeout)
    while Date() < deadline {
      if PDFDocument(url: url)?.page(at: 0)?.annotations.count == count { return true }
      RunLoop.current.run(until: Date().addingTimeInterval(0.02))
    }
    return false
  }

  /// 重复 attach 同一文档是 no-op：分栏焦点认领每次点击都会调用 attach，
  /// 不得吞掉防抖窗口内的脏标记，也不得触发标注列表刷新
  func testReattachSameDocumentIsNoOp() throws {
    let (dir, url, doc) = try makePDFFixture()
    defer { try? FileManager.default.removeItem(at: dir) }

    let store = makeStore()
    store.attach(document: doc, url: url)
    store.add(makeHighlight(), to: doc.page(at: 0)!)
    let revisionBefore = store.revision

    store.attach(document: doc, url: url)
    XCTAssertTrue(store.hasUnsavedChanges, "同一文档重复 attach 不得吞掉挂起改动")
    XCTAssertEqual(store.revision, revisionBefore, "同一文档重复 attach 不得触发列表刷新")
  }

  // MARK: - Popup 伴侣摘除（蓝框吞划词回归）

  /// 回归：从磁盘加载回来的 Popup 伴侣类名是基类 PDFAnnotation，此前 attach 按
  /// `is PDFAnnotationPopup` 判类导致漏摘——残留伴侣留在 /Annots 里参与命中测试，
  /// PDFView 给它画带手柄的蓝框并吃掉那块区域的划词（有批注的页点正文即出框）
  func testAttachRemovesPopupLoadedAsBaseClass() throws {
    let (dir, url, doc) = try makePDFFixture()
    defer { try? FileManager.default.removeItem(at: dir) }
    let page = doc.page(at: 0)!
    let popup = PDFAnnotation(
      bounds: CGRect(x: 8, y: 20, width: 128, height: 64),
      forType: .popup, withProperties: nil)
    page.addAnnotation(popup)
    let highlight = makeHighlight()
    page.addAnnotation(highlight)
    XCTAssertFalse(popup is PDFAnnotationPopup, "磁盘加载形态的前提：伴侣不是 PDFAnnotationPopup")

    makeStore().attach(document: doc, url: url)

    XCTAssertFalse(page.annotations.contains { $0.isPopup }, "Popup 伴侣必须从页面摘除")
    XCTAssertTrue(page.annotations.contains { $0 === highlight }, "普通标注不得被连带摘除")
    let flags = (highlight.value(forAnnotationKey: PDFAnnotationKey(rawValue: "F")) as? NSNumber)?.intValue ?? 0
    XCTAssertNotEqual(flags & PDFAnnotationStore.annotationReadOnlyFlag, 0, "普通标注须用标准 /F ReadOnly 锁定")
  }

  /// 批注视觉在 MarkPDF 内全部由覆盖层负责：attach 后原生 /Text 气泡与同组正文
  /// 范围标记必须隐藏；普通下划线不能被误伤。
  func testAttachHidesNativeCommentVisualsButKeepsOrdinaryUnderlineVisible() throws {
    let (dir, url, doc) = try makePDFFixture()
    defer { try? FileManager.default.removeItem(at: dir) }
    let page = try XCTUnwrap(doc.page(at: 0))
    let groupID = UUID().uuidString

    let marker = PDFAnnotation(
      bounds: CGRect(x: 4, y: 20, width: 22, height: 22),
      forType: .text, withProperties: nil)
    marker.userName = groupID
    page.addAnnotation(marker)
    let target = PDFAnnotation(
      bounds: CGRect(x: 30, y: 20, width: 40, height: 12),
      forType: .underline, withProperties: nil)
    target.userName = groupID
    page.addAnnotation(target)
    let ordinary = PDFAnnotation(
      bounds: CGRect(x: 30, y: 50, width: 40, height: 12),
      forType: .underline, withProperties: nil)
    ordinary.userName = UUID().uuidString
    page.addAnnotation(ordinary)

    XCTAssertTrue(marker.shouldDisplay)
    XCTAssertTrue(target.shouldDisplay)
    XCTAssertTrue(ordinary.shouldDisplay)

    makeStore().attach(document: doc, url: url)

    XCTAssertFalse(marker.shouldDisplay, "自绘卡片启用后不得再显示原生气泡")
    XCTAssertFalse(target.shouldDisplay, "批注正文只显示自绘虚线框，不得重复显示下划线")
    XCTAssertTrue(ordinary.shouldDisplay, "独立的下划线标注不能被批注显示策略误伤")
  }

  func testHideNativeCommentVisualIsIdempotent() {
    let marker = PDFAnnotation(bounds: .zero, forType: .text, withProperties: nil)
    XCTAssertTrue(PDFAnnotationStore.hideNativeCommentVisualForOverlay(marker))
    XCTAssertFalse(marker.shouldDisplay)
    XCTAssertFalse(PDFAnnotationStore.hideNativeCommentVisualForOverlay(marker))
  }

  func testCommentConnectorStrokeWidthTracksPDFScale() {
    XCTAssertEqual(
      CommentConnectorLayer.strokeWidth(for: 0.25, backingScaleFactor: 2),
      0.5, accuracy: 0.001)
    XCTAssertEqual(
      CommentConnectorLayer.strokeWidth(for: 1, backingScaleFactor: 2),
      1, accuracy: 0.001)
    XCTAssertEqual(
      CommentConnectorLayer.strokeWidth(for: 2, backingScaleFactor: 2),
      2, accuracy: 0.001)
    XCTAssertEqual(
      CommentConnectorLayer.strokeWidth(for: 0.25, backingScaleFactor: 1),
      1, accuracy: 0.001)
  }

  func testCommentConnectorFrameHitReturnsItsMarker() {
    let layer = CommentConnectorLayer(frame: CGRect(x: 0, y: 0, width: 200, height: 200))
    let marker = PDFAnnotation(
      bounds: CGRect(x: 4, y: 20, width: 22, height: 22),
      forType: .text, withProperties: nil)
    layer.frames = [
      .init(
        rect: CGRect(x: 40, y: 50, width: 80, height: 20),
        color: .systemBlue, lineWidth: 2, marker: marker)
    ]

    XCTAssertTrue(layer.marker(at: CGPoint(x: 60, y: 60)) === marker)
    XCTAssertTrue(layer.hitTest(CGPoint(x: 60, y: 60)) === layer)
    XCTAssertNil(layer.marker(at: CGPoint(x: 10, y: 10)))
    XCTAssertNil(layer.hitTest(CGPoint(x: 10, y: 10)))
  }

  func testCommentRangesKeepNarrowCharactersAndIgnoreLegacyDotsAndOtherGroups() {
    let page = PDFPage()
    let marker = PDFAnnotation(bounds: CGRect(x: 0, y: 0, width: 22, height: 22), forType: .text, withProperties: nil)
    marker.userName = UUID().uuidString
    page.addAnnotation(marker)
    let rects = [CGRect(x: 180, y: 120, width: 80, height: 12), CGRect(x: 40, y: 100, width: 2, height: 12)]
    for rect in rects {
      let a = PDFAnnotation(bounds: rect, forType: .underline, withProperties: nil)
      a.userName = marker.userName
      page.addAnnotation(a)
    }
    let dot = PDFAnnotation(bounds: CGRect(x: 5, y: 5, width: 1.1, height: 1.1), forType: .highlight, withProperties: nil)
    dot.userName = marker.userName
    page.addAnnotation(dot)
    let unrelated = PDFAnnotation(bounds: CGRect(x: 20, y: 120, width: 280, height: 12), forType: .highlight, withProperties: nil)
    unrelated.userName = UUID().uuidString
    page.addAnnotation(unrelated)
    XCTAssertEqual(AnnotationToolbarController.commentLineRects(for: marker, on: page), rects)
    XCTAssertEqual(AnnotationToolbarController.commentConnectionAnchor(lineRects: rects, isLeft: true), NSPoint(x: 40, y: 106))
    XCTAssertEqual(AnnotationToolbarController.commentConnectionAnchor(lineRects: rects, isLeft: false), NSPoint(x: 260, y: 126))
  }

  func testCommentWithOnlyAnAuthorNameDoesNotClaimUnrelatedTextRanges() {
    let page = PDFPage()
    let marker = PDFAnnotation(bounds: .zero, forType: .text, withProperties: nil)
    marker.userName = "Reader"
    let annotation = PDFAnnotation(bounds: CGRect(x: 20, y: 100, width: 300, height: 12), forType: .underline, withProperties: nil)
    annotation.userName = "Reader"
    page.addAnnotation(marker)
    page.addAnnotation(annotation)
    XCTAssertTrue(AnnotationToolbarController.commentLineRects(for: marker, on: page).isEmpty)
  }

  /// isPopup 兼容 PDFKit 上报的两种子类型形态
  func testIsPopupAcceptsBothSubtypeForms() {
    let annotation = PDFAnnotation(bounds: .zero, forType: .popup, withProperties: nil)
    XCTAssertTrue(annotation.isPopup)
    XCTAssertFalse(makeHighlight().isPopup)
  }

  // MARK: - 目的地错配（数据损失事故回归）

  /// 事故回归：切标签时视图的 url 先更新、document 要等异步加载完才换，那个空窗里的
  /// 焦点认领会把「旧文档 + 新路径」配成一对 → 写回把 A 文档整份写进 B 文件
  ///（实测答案那份覆盖了讲义，112 页原稿全丢）。attach 必须按文档自带 URL 纠正，
  /// 另一份文件的字节一个都不许动
  func testAttachCorrectsMismatchedTargetToDocumentURL() throws {
    let dir = FileManager.default.temporaryDirectory
      .appendingPathComponent("PDFAnnotationStoreTests-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    let urlA = dir.appendingPathComponent("a.pdf")
    let urlB = dir.appendingPathComponent("b.pdf")
    XCTAssertTrue(makePDFDocument().write(to: urlA))
    XCTAssertTrue(makePDFDocument().write(to: urlB))
    let bytesB = try Data(contentsOf: urlB)
    let docA = try XCTUnwrap(PDFDocument(url: urlA))

    // 错配：A 的文档配 B 的路径
    let store = makeStore()
    store.attach(document: docA, url: urlB)
    XCTAssertEqual(
      store.currentFileURL?.lastPathComponent, urlA.lastPathComponent,
      "目的地必须按文档自带 URL 纠正")

    store.add(makeHighlight(), to: docA.page(at: 0)!)
    store.flushPendingWrites(blocking: true)

    XCTAssertEqual(PDFDocument(url: urlA)?.page(at: 0)?.annotations.count, 1, "标注应写进 A")
    XCTAssertEqual(try Data(contentsOf: urlB), bytesB, "B 文件必须一个字节都没动")
    XCTAssertFalse(
      FileManager.default.fileExists(atPath: urlB.appendingPathExtension("bak").path),
      "B 不该被写回，更不该产生 .bak")
  }

  /// 同一文件判定：符号链接与 /private 前缀等路径形态归一后再比
  func testIsSameFileNormalizesPathForms() throws {
    let dir = FileManager.default.temporaryDirectory
      .appendingPathComponent("PDFAnnotationStoreTests-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    let real = dir.appendingPathComponent("real.pdf")
    try Data("pdf".utf8).write(to: real)
    let link = dir.appendingPathComponent("link.pdf")
    try FileManager.default.createSymbolicLink(at: link, withDestinationURL: real)

    XCTAssertTrue(PDFAnnotationStore.isSameFile(real, link))
    XCTAssertTrue(PDFAnnotationStore.isSameFile(real, dir.appendingPathComponent("./real.pdf")))
    XCTAssertFalse(PDFAnnotationStore.isSameFile(real, dir.appendingPathComponent("other.pdf")))
  }
  /// sidecar 恢复去重（分栏焦点来回重跑 attach / 开启只读模式前已写进本体的标注）：
  /// 页面已有同款（类型+位置）标注时不得再叠加副本
  func testHasTwinDetectsDuplicateOnPage() {
    let doc = makePDFDocument()
    let page = doc.page(at: 0)!
    let existing = PDFAnnotation(bounds: CGRect(x: 10, y: 20, width: 100, height: 12), forType: .highlight, withProperties: nil)
    page.addAnnotation(existing)

    let same = PDFAnnotation(bounds: CGRect(x: 10, y: 20, width: 100, height: 12), forType: .highlight, withProperties: nil)
    XCTAssertTrue(PDFAnnotationStore.hasTwin(of: same, on: page), "同类型同位置为孪生")
    let differentType = PDFAnnotation(bounds: CGRect(x: 10, y: 20, width: 100, height: 12), forType: .underline, withProperties: nil)
    XCTAssertFalse(PDFAnnotationStore.hasTwin(of: differentType, on: page), "类型不同不算孪生")
    let moved = PDFAnnotation(bounds: CGRect(x: 40, y: 20, width: 100, height: 12), forType: .highlight, withProperties: nil)
    XCTAssertFalse(PDFAnnotationStore.hasTwin(of: moved, on: page), "位置不同不算孪生")
  }

}
