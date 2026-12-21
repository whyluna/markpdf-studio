import WebKit
import XCTest

@testable import MarkPDF

@MainActor
final class CSVTests: XCTestCase {
  private func waitFor(line: UInt = #line, _ condition: () -> Bool) async throws {
    for _ in 0..<200 {
      if condition() { return }
      try await Task.sleep(for: .milliseconds(20))
    }
    XCTFail("Timed out waiting for CSV state", line: line)
    throw CocoaError(.fileReadUnknown)
  }

  func testRestoresLegacyTabEditsLiveCellAndSavesWithoutReformatting() async throws {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent(
      UUID().uuidString + ".CSV")
    let original =
      "\u{FEFF}id,score,note\r\n001,\"1.20\",\"line 1,\r\nline 2\"\r\n002,6.02e+23,\r\n"
    try Data(original.utf8).write(to: url)
    defer { try? FileManager.default.removeItem(at: url) }
    XCTAssertTrue(ExternalOpenCoordinator.shouldHandle(url, isDirectory: false))
    let tabs = TabStore()
    tabs.restore(
      tabStates: [[.init(path: url.path, kind: "other")]],
      activeTabPaths: [url.path], activeGroupIndex: 0)
    let store = try XCTUnwrap(tabs.activeCSVStore)
    XCTAssertNil(tabs.activeEditorStore)
    try await waitFor { !store.isLoading }
    XCTAssertEqual(store.text, original)
    let session = store.csvSession
    let web = session.web
    web.frame = NSRect(x: 0, y: 0, width: 800, height: 550)
    session.sync(dark: false)
    try await waitFor { session.rows == 3 && session.columns == 3 }
    let info = try await web.evaluateJavaScript(
      """
      const grid = document.getElementById("grid");
      const key = key => grid.dispatchEvent(new KeyboardEvent("keydown",{key}));
      key("ArrowDown"); key("ArrowRight"); key("Enter");
      const input = document.getElementById("edit");
      const before = input.value;
      input.value = '2,345';
      before
      """)
    XCTAssertEqual(info as? String, "1.20")
    let ok = await store.refreshFromKernel()
    XCTAssertTrue(ok)
    XCTAssertTrue(store.flushPendingSave())
    let expected = original.replacingOccurrences(of: "1.20", with: "2,345")
    XCTAssertEqual(try Data(contentsOf: url), Data(expected.utf8))

    session.zoom(2, at: CGPoint(x: 220, y: 125))
    // The native bridge queues notifications on the main queue.
    await withCheckedContinuation { continuation in
      DispatchQueue.main.async { continuation.resume() }
    }
    let height = try await web.evaluateJavaScript(
      "parseInt(document.getElementById('plane').style.height,10)")
    XCTAssertEqual(height as? Int, 4 * 62)
    session.zoomOut()
    XCTAssertLessThan(session.scale, 2)
    session.resetZoom()
    XCTAssertEqual(session.scale, 1)
    session.command("paste", text: "A\tB\nC\tD")
    try await waitFor { store.text.contains("001,\"A\",\"B\"") && store.text.contains("002,C,D") }
    session.command("undo")
    try await waitFor { store.text == expected }
    session.command("redo")
    try await waitFor { store.text.contains("002,C,D") }
    try Data("external".utf8).write(to: url)
    XCTAssertFalse(store.flushPendingSave())
    XCTAssertTrue(store.hasUnsavedChanges)
    XCTAssertEqual(try Data(contentsOf: url), Data("external".utf8))
  }

  func testFrozenHeaderStaysInPlaceBeforeAndAfterScrollFrames() async throws {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".csv")
    let line = (0..<48).map { "value\($0)" }.joined(separator: ",") + "\n"
    try Data(String(repeating: line, count: 1200).utf8).write(to: url)
    defer { try? FileManager.default.removeItem(at: url) }
    let store = EditorStore()
    store.loadFile(url)
    try await waitFor { !store.isLoading }
    let session = store.csvSession
    let web = session.web
    web.frame = NSRect(x: 0, y: 0, width: 720, height: 420)
    session.sync(dark: false)
    try await waitFor { session.rows == 1200 }
    let issues = try await web.evaluateJavaScript("""
      (() => {
        const grid = document.getElementById("grid");
        const cell = (r,c) => grid.querySelector('[data-row="'+r+'"][data-col="'+c+'"]');
        const top = el => el.getBoundingClientRect().top;
        const first = cell(0,0), letter = cell(-1,0), y = top(first), errors = [];
        // Observe the interval between native scrolling and the next JS paint,
        // even when WebKit throttles animation frames for an offscreen test.
        const raf = window.requestAnimationFrame;
        let paint;
        window.requestAnimationFrame = fn => { paint = fn; return 1; };
        function scroll(x,y) {
          grid.scrollLeft = x;
          grid.scrollTop = y;
          grid.onscroll();
        }
        try {
          for (const offset of [1300, 7800, 332, 19000]) {
            scroll(0,offset);
            if (top(first) !== y || top(letter) !== top(grid)) errors.push("before paint");
            paint?.();
            if (cell(0,0) !== first || cell(-1,0) !== letter) errors.push("header replaced");
            if (top(cell(0,0)) !== y) errors.push("after paint");
          }
          if (!cell(615,0)) errors.push("body not scrolled");
          const key = (target,key) => target.dispatchEvent(new KeyboardEvent("keydown",{key,bubbles:true}));
          key(grid,"Enter");
          const editor=document.getElementById("edit");
          scroll(0,8700);
          if (editor.hidden || top(editor)!==y) errors.push("editing frozen cell");
          paint?.();
          key(editor,"Escape");
          const header = cell(0,14);
          scroll(1250,19000);
          if (!header || top(header)!==y) errors.push("horizontal before paint");
          paint?.();
          const mid = cell(0,14);
          if (!mid || mid!==header || top(mid) !== y || mid.getBoundingClientRect().left !== cell(615,14)?.getBoundingClientRect().left)
            errors.push("column alignment");
          if (cell(0,-1).getBoundingClientRect().left !== grid.getBoundingClientRect().left)
            errors.push("corner scrolled");
          const freeze = document.getElementById("freeze");
          freeze.click();
          if (cell(0,14)) errors.push("unfreeze");
          freeze.click();
          window.bridge.receive({type:"editor.csvZoom",payload:{scale:1.5}});
          if (top(cell(0,14)) !== top(grid)+47) errors.push("zoom");
          scroll(1250,grid.scrollHeight);
          paint?.();
          if (top(cell(0,14)) !== top(grid)+47 || !cell(1199,14)) errors.push("last row");
        } finally {
          window.requestAnimationFrame = raf;
        }
        return errors;
      })()
      """)
    XCTAssertEqual(issues as? [String], [])
    XCTAssertFalse(store.hasUnsavedChanges)
  }

  func testZoomShortcutsOnlyAffectFocusedGrid() throws {
    let store = EditorStore()
    let session = store.csvSession
    let window = NSWindow(
      contentRect: NSRect(x: 0, y: 0, width: 800, height: 500), styleMask: [.titled],
      backing: .buffered, defer: false)
    window.isReleasedWhenClosed = false
    defer { window.close() }
    window.contentView = session.web
    XCTAssertTrue(window.makeFirstResponder(session.web))
    // Exercise the session directly, without posting events to the system.
    func key(_ character: String, code: UInt16) throws -> NSEvent {
      try XCTUnwrap(NSEvent.keyEvent(
        with: .keyDown, location: .zero, modifierFlags: .command, timestamp: 0,
        windowNumber: window.windowNumber, context: nil, characters: character,
        charactersIgnoringModifiers: character, isARepeat: false, keyCode: code))
    }
    XCTAssertNil(session.handle(try key("=", code: 24)))
    XCTAssertEqual(session.scale, 1.1, accuracy: 0.001)
    XCTAssertNil(session.handle(try key("-", code: 27)))
    XCTAssertEqual(session.scale, 1, accuracy: 0.001)
    XCTAssertNil(session.handle(try key("+", code: 24)))
    XCTAssertGreaterThan(session.scale, 1)
    XCTAssertNil(session.handle(try key("0", code: 29)))
    XCTAssertEqual(session.scale, 1)
    window.makeFirstResponder(nil)
    XCTAssertNotNil(session.handle(try key("-", code: 27)))
    XCTAssertEqual(session.scale, 1)
  }

  func testOpenCSVOnceAndRejectUndecodableFile() async throws {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent(
      UUID().uuidString + ".csv")
    let data = Data([0xff, 0x00, 0x2c, 0xee])
    try data.write(to: url)
    defer { try? FileManager.default.removeItem(at: url) }
    let tabs = TabStore()
    tabs.open(url: url)
    tabs.open(url: url)
    XCTAssertEqual(tabs.activeGroup.tabs.count, 1)
    let store = try XCTUnwrap(tabs.activeCSVStore)
    try await waitFor { !store.isLoading }
    XCTAssertNil(store.currentFileURL)
    XCTAssertNotNil(store.lastError)
    XCTAssertFalse(store.hasUnsavedChanges)
    XCTAssertEqual(try Data(contentsOf: url), data)
  }
}
