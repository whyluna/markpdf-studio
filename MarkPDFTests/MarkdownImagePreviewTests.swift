import AppKit
import SwiftUI
import WebKit
import XCTest

@testable import MarkPDF

@MainActor
final class MarkdownImagePreviewTests: XCTestCase {
  private func waitUntil(line: UInt = #line, _ condition: () async throws -> Bool) async throws {
    for _ in 0..<150 {
      if (try? await condition()) == true { return }
      try await Task.sleep(for: .milliseconds(20))
    }
    XCTFail("Timed out waiting for the preview", line: line)
    throw PreviewError.timeout
  }

  private enum PreviewError: Error { case timeout }

  func testMenuOnlyAcceptsLocalImagesBelowAllowedRoots() throws {
    let temp = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: temp) }
    let root = temp.appendingPathComponent("note")
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    let file = root.appendingPathComponent("chart 1.png")
    let outside = temp.appendingPathComponent("secret.png")
    let link = root.appendingPathComponent("alias.png")
    let text = root.appendingPathComponent("draft.md")
    for url in [file, outside, text] { try Data().write(to: url) }
    try FileManager.default.createSymbolicLink(at: link, withDestinationURL: outside)
    func resolved(_ url: URL) -> URL? {
      MarkdownImagePreview.imageFile(
        url.absoluteString.replacingOccurrences(of: "file://", with: "markpdf-file://"),
        roots: [root])
    }
    XCTAssertEqual(resolved(file)?.path, file.resolvingSymlinksInPath().path)
    XCTAssertNil(resolved(outside))
    XCTAssertNil(resolved(link))
    XCTAssertNil(resolved(text))
    XCTAssertNil(MarkdownImagePreview.imageFile("https://example.org/chart.png", roots: [root]))
  }

  func testPreviewCoversWindowAndPreservesEditorSelectionAndScroll() async throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    let svg =
      #"<svg xmlns="http://www.w3.org/2000/svg" width="2200" height="1250"><rect width="2200" height="1250" fill="white"/></svg>"#
    try svg.write(to: dir.appendingPathComponent("chart.svg"), atomically: true, encoding: .utf8)
    let doc =
      "# Demo\n\n![First](chart.svg)\n\n" + String(repeating: "body\n\n", count: 220)
      + "![Last](chart.svg)"
    let editor = MarkdownEditorView(
      text: .constant(doc), documentID: dir.appendingPathComponent("note.md"))
    let window = NSWindow(
      contentRect: NSRect(x: 0, y: 0, width: 1080, height: 720),
      styleMask: [.titled, .closable], backing: .buffered, defer: false)
    window.isReleasedWhenClosed = false
    window.contentView = NSHostingView(
      rootView: HStack {
        editor
        Color.gray.frame(width: 330)
      })
    window.alphaValue = 0
    window.orderBack(nil)
    defer { window.close() }
    func findWeb(_ node: NSView) -> WKWebView? {
      if let web = node as? WKWebView { return web }
      for child in node.subviews {
        if let web = findWeb(child) { return web }
      }
      return nil
    }
    let host = try XCTUnwrap(window.contentView)
    try await waitUntil { findWeb(host) != nil }
    let web = try XCTUnwrap(findWeb(host))
    try await waitUntil {
      try await web.evaluateJavaScript(
        "document.querySelector('.cm-rendered-image')?.naturalWidth > 0") as? Bool == true
    }
    // A headless window may throttle animation frames. Force the first
    // measurement, then scroll and click in one turn of the WebKit event loop.
    let before = try await web.evaluateJavaScript("window.__cmView.state.selection.main.head")
    let click = try await web.evaluateJavaScript(
      """
      (() => {
        const view = window.__cmView;
        view.coordsAtPos(0);
        view.scrollDOM.scrollTop = 45;
        const image = document.querySelector('.cm-rendered-image');
        const down = new MouseEvent("mousedown",{bubbles:true,cancelable:true,button:0});
        image.dispatchEvent(down);
        const scroll = view.scrollDOM.scrollTop;
        image.click();
        return {scroll, prevented:down.defaultPrevented};
      })()
      """) as? [String: Any]
    let scroll = try XCTUnwrap(click?["scroll"] as? Int)
    XCTAssertEqual(scroll, 45)
    XCTAssertEqual(click?["prevented"] as? Bool, true)
    func preview() -> WKWebView? {
      MarkdownImagePreview.overlay(in: window)
    }
    try await waitUntil { preview() != nil }
    let lightbox = try XCTUnwrap(preview())
    try await waitUntil {
      try await lightbox.evaluateJavaScript(
        "document.querySelector('.mp-preview-image')?.naturalWidth > 0") as? Bool == true
    }
    XCTAssertEqual(lightbox.bounds.width, host.bounds.width, accuracy: 1)
    XCTAssertTrue(lightbox.superview === host.superview)
    XCTAssertEqual(lightbox.bounds.height, window.contentLayoutRect.height, accuracy: 1)
    XCTAssertGreaterThan(lightbox.bounds.width, web.bounds.width)
    let result = try await lightbox.evaluateJavaScript(
      """
      (() => {
        const stage = document.querySelector('.mp-image-stage');
        const image = stage.querySelector('img');
        const fitWidth = image.getBoundingClientRect().width;
        image.dispatchEvent(new MouseEvent("dblclick",{clientX:380,clientY:240}));
        const actual = image.getBoundingClientRect().width;
        const send = payload => window.bridge.receive({type:"editor.imageGesture",payload});
        send({scale:1.25});
        const zoomed = image.getBoundingClientRect();
        for (let i=0; i<24; i++) send({action:"pan",x:-8,y:0.8});
        image.dispatchEvent(new WheelEvent("wheel",{bubbles:true,deltaX:20,deltaY:1}));
        const panned = image.getBoundingClientRect();
        if (zoomed.width !== 2750 || panned.width !== zoomed.width || panned.left >= zoomed.left) return false;
        image.dispatchEvent(new MouseEvent("dblclick"));
        const reset = image.getBoundingClientRect().width;
        const root = document.querySelector('.cm-lightbox');
        root.dispatchEvent(new KeyboardEvent("keydown",{key:"ArrowRight"}));
        return fitWidth <= stage.clientWidth+1 && actual === 2200 && Math.abs(reset-fitWidth)<1 &&
          root.querySelector('.cm-lightbox-caption').textContent === "Last";
      })()
      """)
    XCTAssertEqual(result as? Bool, true)
    // Simulate a late scroll adjustment behind the preview.
    _ = try await web.evaluateJavaScript("window.__cmView.scrollDOM.scrollTop = 250")
    _ = try await lightbox.evaluateJavaScript("document.querySelector('.mp-image-close').click()")
    try await waitUntil {
      guard preview() == nil else { return false }
      return try await web.evaluateJavaScript("window.__cmView.scrollDOM.scrollTop") as? Int == scroll
    }
    let after = try await web.evaluateJavaScript("window.__cmView.state.selection.main.head")
    let top = try await web.evaluateJavaScript("window.__cmView.scrollDOM.scrollTop")
    let text = try await web.evaluateJavaScript("window.__cmView.state.doc.toString()")
    XCTAssertEqual(after as? Int, before as? Int)
    XCTAssertEqual(top as? Int, scroll)
    XCTAssertEqual(text as? String, doc)
  }
}
