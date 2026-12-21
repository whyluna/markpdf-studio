import AppKit
import SwiftUI
import WebKit
import XCTest
@testable import MarkPDF

@MainActor
final class MarkdownRefreshTests: XCTestCase {
  func testLongMarkdownScrollExtentAndLanguageMenu() async throws {
    let config = WKWebViewConfiguration()
    config.websiteDataStore = .nonPersistent()
    let web = WKWebView(frame: CGRect(x: 0, y: 0, width: 1100, height: 740), configuration: config)
    let base = try XCTUnwrap(Bundle.main.url(forResource: "index", withExtension: "html"))
    let page = try XCTUnwrap(URL(string: base.absoluteString + "?app=1&lang=zh"))
    web.loadFileURL(page, allowingReadAccessTo: base.deletingLastPathComponent())
    for _ in 0..<150 {
      if (try? await web.evaluateJavaScript("!!window.__cmView")) as? Bool == true { break }
      try await Task.sleep(for: .milliseconds(20))
    }
    let script = #"""
      const send = (type,payload) => bridge.receive({type:"editor."+type,payload});
      const v = window.__cmView, scroller = v.scrollDOM;
      send("setContent",{text:"# Figfold 研页\n\n正文",welcome:true});
      if (v.state.selection.main.head !== v.state.doc.line(2).from || scroller.scrollTop !== 0)
        throw new Error("The welcome title must be visible and outside the active line.");
      const wait = ms => new Promise(resolve => setTimeout(resolve,ms));
      const sections = Array.from({length:18}, (_,i) =>
        "| 序号 | 说明 | 状态 |\n|---|---|---|\n" +
        Array.from({length:5}, (_,j) => "| " + i + "-" + j + " | " + "多行内容测试".repeat(23) + " | 完成 |").join("\n"));
      send("setTypography",{layout:"fixed",pageWidth:830,fontSize:16,lineHeight:1.75});
      send("setContent",{text:"示例\n\n~~~python\nprint(1)\n~~~\n\n"+sections.join("\n\n")});
      await document.fonts.ready;
      await wait(270);
      v.measure();
      document.querySelector(".code-picker").click();
      const menu = document.querySelector(".language-list");
      const height = menu.offsetHeight;
      menu.scrollTop = menu.scrollHeight;
      await wait(60);
      const stableMenu = menu.isConnected && height === menu.offsetHeight && height <= 270 &&
        menu.scrollTop > 0 && scroller.scrollTop === 0 && parseFloat(getComputedStyle(menu).fontSize) >= 14;
      menu.dispatchEvent(new KeyboardEvent("keydown", {key:"Escape"}));
      const initial = scroller.scrollHeight;
      let drift = 0;
      for (let i = 1; i <= 12; i++) {
        scroller.scrollTop = (initial - scroller.clientHeight) * i / 12;
        await wait(18);
        v.measure();
        drift = Math.max(drift, Math.abs(initial - scroller.scrollHeight));
      }
      return [stableMenu, initial, drift / initial];
      """#
    let value: Any? = try await withCheckedThrowingContinuation { continuation in
      web.callAsyncJavaScript(script, arguments: [:], in: nil, in: .page) { result in
        continuation.resume(with: result)
      }
    }
    let results = try XCTUnwrap(value as? [NSNumber])
    XCTAssertTrue(results[0].boolValue)
    XCTAssertGreaterThan(results[1].intValue, 8000)
    XCTAssertLessThan(results[2].doubleValue, 0.04)
  }

  func testAssistantCodePresentation() {
    XCTAssertEqual(AICodeBlockView.codeFont.familyName, "JetBrains Mono")
    XCTAssertEqual(AICodeBlockView.displayName("ts"), "TypeScript")
    XCTAssertEqual(AICodeBlockView.displayName("cuda"), "CUDA")
  }

  func testDraftIdentityAndFirstSave() async throws {
    let group = TabGroup()
    group.openDraft()
    let first = try XCTUnwrap(group.activeEditorStore)
    XCTAssertEqual(first.text, "")
    XCTAssertFalse(first.hasUnsavedChanges)
    first.contentDidChange("第一份")
    group.openDraft()
    let second = try XCTUnwrap(group.activeEditorStore)
    XCTAssertNotEqual(first.documentKey, second.documentKey)
    second.contentDidChange("第二份")
    let target = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".md")
    defer { try? FileManager.default.removeItem(at: target) }
    try second.adoptSavedFile(target)
    group.adopt(second, at: target)
    XCTAssertTrue(group.activeEditorStore === second)
    XCTAssertEqual(group.activeTab?.url, target)
    XCTAssertEqual(try String(contentsOf: target, encoding: .utf8), "第二份")
    XCTAssertEqual(first.text, "第一份")
    XCTAssertTrue(first.hasUnsavedChanges)
  }

  func testSaveConflictAndLineEndings() async throws {
    let target = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".md")
    defer { try? FileManager.default.removeItem(at: target) }
    try "one\r\ntwo".write(to: target, atomically: true, encoding: .utf8)
    let store = EditorStore()
    store.loadFile(target)
    for _ in 0..<100 where store.isLoading { try await Task.sleep(for: .milliseconds(20)) }
    XCTAssertEqual(store.text, "one\ntwo")
    store.contentDidChange("one\n2")
    XCTAssertTrue(store.flushPendingSave())
    XCTAssertEqual(try String(contentsOf: target, encoding: .utf8), "one\r\n2")
    try "external".write(to: target, atomically: true, encoding: .utf8)
    store.contentDidChange("mine")
    XCTAssertFalse(store.flushPendingSave())
    XCTAssertTrue(store.hasUnsavedChanges)
    XCTAssertEqual(try String(contentsOf: target, encoding: .utf8), "external")
  }

  func testKernelSnapshotPrecedesSave() async {
    let store = EditorStore()
    store.initializeBlankDraft()
    store.readLiveText = { $0("last keystroke") }
    let success = await store.refreshFromKernel()
    XCTAssertTrue(success)
    XCTAssertEqual(store.text, "last keystroke")
    store.readLiveText = { $0(nil) }
    let failed = await store.refreshFromKernel()
    XCTAssertFalse(failed)
    XCTAssertEqual(store.text, "last keystroke")
  }

  func testTableEscapesAndNestedCode() {
    XCTAssertEqual(AIMessageTextView.splitTableCells(#"| first \| last | a<br>b |"#), ["first | last","a\nb"])
    XCTAssertEqual(AIMessageTextView.parseBlocks("a|b\n:---|---:\n1|2"), [.table([["a","b"],["1","2"]], align:["left","right"])])
    XCTAssertEqual(MarkdownBlockSegmenter.segments("~~~~md\n~~~\n~~~~"), [.code(language:"md",code:"~~~")])
    let markdown = "~~~md\n![x](a.png)\n~~~\n" + "\u{60}![x](b.png)\u{60}\n![x](c.png)"
    XCTAssertEqual(MarkdownImageLinkRewriter.rewrite(markdown: markdown, fromOldDir: URL(fileURLWithPath: "/a"),
      toNewDir: URL(fileURLWithPath: "/a/b")), markdown.replacingOccurrences(of: "(c.png)", with: "(../c.png)"))
  }

  func testTypingAndSwitchingBetweenNativeDraftTabs() async throws {
    let session = WindowSession(snapshotStore: WorkspaceSnapshotStore(), aiSettings: AISettingsStore(),
      aiKeys: AIKeyStore(), aiSessions: AISessionRepository())
    let group = session.tabStore.activeGroup
    let settings = SettingsStore(defaults: UserDefaults(suiteName: "MarkdownRefreshTests")!)
    let root = TabGroupPane(group: group)
      .environmentObject(session).environmentObject(session.tabStore)
      .environmentObject(session.tabDragStore).environmentObject(session.workspaceStore)
      .environmentObject(session.stateStore).environmentObject(settings).environmentObject(session.pdfStore)
    let window = NSWindow(contentRect: NSRect(x: 0,y: 0,width: 1080,height: 640),
      styleMask: [.titled, .closable], backing: .buffered, defer: false)
    window.isReleasedWhenClosed = false
    window.contentView = NSHostingView(rootView: root)
    window.alphaValue = 0
    window.orderBack(nil)
    defer { window.close() }
    func findWebView(_ view: NSView) -> WKWebView? {
      if let web = view as? WKWebView { return web }
      for child in view.subviews {
        if let found = findWebView(child) { return found }
      }
      return nil
    }
    func waitForEditor(_ store: EditorStore) async throws -> WKWebView {
      for _ in 0..<200 {
        if store.readLiveText != nil, let web = findWebView(window.contentView!) {
          let value = try? await web.evaluateJavaScript("window.__cmView?.state.doc.toString()")
          if value as? String == store.text { return web }
        }
        try await Task.sleep(for: .milliseconds(20))
      }
      throw CocoaError(.fileReadUnknown)
    }
    group.openDraft()
    let a = try XCTUnwrap(group.activeEditorStore)
    let first = try XCTUnwrap(group.activeTab)
    let web = try await waitForEditor(a)
    _ = try await web.evaluateJavaScript("bridge.receive({type:'editor.insertAtCursor',payload:{text:'A尾字'}})")
    group.openDraft()
    let b = try XCTUnwrap(group.activeEditorStore)
    let second = try await waitForEditor(b)
    _ = try await second.evaluateJavaScript("bridge.receive({type:'editor.insertAtCursor',payload:{text:'B'}})")
    group.activate(first)
    let back = try await waitForEditor(a)
    XCTAssertEqual(a.text, "A尾字")
    XCTAssertEqual(b.text, "B")
    a.mode = .reading
    for _ in 0..<50 {
      if try await back.evaluateJavaScript("__cmView.state.readOnly") as? Bool == true { break }
      try await Task.sleep(for: .milliseconds(20))
    }
    let value = try await back.evaluateJavaScript("""
      bridge.receive({type:'editor.insertAtCursor',payload:{text:'禁止写入'}})
      window.__cmView.state.doc.toString()
      """)
    XCTAssertEqual(value as? String, "A尾字")
    session.panelLayout.isDetailPanelPresented = false
    session.toggleAssistant()
    XCTAssertTrue(session.panelLayout.isDetailPanelPresented)
    XCTAssertTrue(session.workspaceStore.isAIAssistantPresented)
  }

  func testPortableExportViaBundledWebView() async throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    let png = try XCTUnwrap(Data(base64Encoded: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="))
    try png.write(to: dir.appendingPathComponent("pixel.png"))
    let session = MarkdownExportSession()
    let doc = "# Title\n\n[Home](#title) ![](pixel.png) $x^2$\n\n- [x] Done\n\n~~~mermaid\ngraph LR\nA-->B\n~~~\n"
    let html: String? = await withCheckedContinuation { continuation in
      session.exportHTML(text: doc, baseURL: dir) { html, _ in continuation.resume(returning: html) }
    }
    let result = try XCTUnwrap(html, session.failureReason ?? "No export response")
    let images = result.components(separatedBy: "<img ").dropFirst().map { String($0.prefix(90)) }
    XCTAssertTrue(result.contains("data:image/png;base64,"), "images: \(images)")
    XCTAssertFalse(result.contains("class=\"cm-image-frame\""))
    XCTAssertFalse(result.contains("class=\"cm-image-edit\""))
    XCTAssertTrue(result.contains("data:font/woff2;base64,"))
    XCTAssertTrue(result.contains("MarkPDF Mono"))
    XCTAssertTrue(result.contains("SIL OPEN FONT LICENSE"))
    XCTAssertTrue(result.contains("href=\"#title\""))
    XCTAssertTrue(result.contains("checked"))
    XCTAssertTrue(result.contains("cm-mermaid-done"))
    XCTAssertFalse(result.contains("图表渲染中"))
    XCTAssertFalse(result.contains("file:///"))
  }
}
