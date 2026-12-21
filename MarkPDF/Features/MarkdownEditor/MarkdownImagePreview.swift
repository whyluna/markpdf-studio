import AppKit
import UniformTypeIdentifiers
import WebKit

/// A separate, window-sized preview leaves the editor's layout, caret and scroll
/// position alone, including when a narrow split pane launched the preview.
@MainActor
final class MarkdownImagePreview: NSObject, WKNavigationDelegate {
  private static let viewID = NSUserInterfaceItemIdentifier("MarkPDF.ImagePreview")

  static func overlay(in window: NSWindow?) -> WKWebView? {
    window?.contentView?.superview?.subviews.first(where: { $0.identifier == viewID }) as? WKWebView
  }

  private var bridge = WebBridge()
  private(set) var viewer: WKWebView?
  private weak var previousResponder: NSResponder?
  private var monitor: Any?
  private var didClose: (() -> Void)?

  func present(
    _ gallery: [String: Any], from editor: WKWebView, roots: [URL], onClose: @escaping () -> Void
  ) {
    guard let window = editor.window, let host = window.contentView, let container = host.superview,
      let images = gallery["images"] as? [[String: String]],
      let index = gallery["index"] as? Int, images.indices.contains(index),
      let page = Bundle.main.url(
        forResource: "image-window", withExtension: "html", subdirectory: "dist")
    else { return }
    close()
    didClose = onClose
    let config = WKWebViewConfiguration()
    config.websiteDataStore = editor.configuration.websiteDataStore
    let handler = LocalFileSchemeHandler()
    handler.allowedRoots = { roots }
    config.setURLSchemeHandler(handler, forURLScheme: LocalFileSchemeHandler.scheme)
    let web = WKWebView(frame: host.bounds, configuration: config)
    web.setValue(false, forKey: "drawsBackground")
    web.navigationDelegate = self
    web.translatesAutoresizingMaskIntoConstraints = false
    viewer = web
    web.identifier = Self.viewID
    previousResponder = window.firstResponder
    // SwiftUI owns the NSHostingView hierarchy. Install the preview as its
    // sibling and align it with the content area below the window toolbar.
    container.addSubview(web, positioned: .above, relativeTo: host)
    let content = window.contentLayoutGuide as? NSLayoutGuide
    NSLayoutConstraint.activate([
      web.leadingAnchor.constraint(equalTo: host.leadingAnchor),
      web.trailingAnchor.constraint(equalTo: host.trailingAnchor),
      web.topAnchor.constraint(equalTo: content?.topAnchor ?? host.topAnchor),
      web.bottomAnchor.constraint(equalTo: host.bottomAnchor),
    ])
    bridge.attach(to: web)
    bridge.on(.ready) { [weak self, weak web] _, _ in
      MainActor.assumeIsolated {
        guard let self, let web, self.viewer === web else { return }
        self.bridge.notify(.previewImages, payload: ["images": images, "index": index])
        web.window?.makeFirstResponder(web)
      }
    }
    bridge.on(.closeImagePreview) { [weak self] _, _ in
      MainActor.assumeIsolated { self?.close() }
    }
    bridge.on(.imageMenu) { [weak self] payload, _ in
      MainActor.assumeIsolated { self?.showMenu(payload, roots: roots) }
    }
    monitor = NSEvent.addLocalMonitorForEvents(matching: [.magnify, .scrollWheel, .keyDown]) {
      [weak self, weak web] event in
      guard let self, let web, let window = web.window, window === event.window else {
        return event
      }
      if event.type == .keyDown {
        if event.keyCode == 53 {
          self.close()
          return nil
        }
        guard event.modifierFlags.contains(.command) else { return event }
        switch event.charactersIgnoringModifiers {
        case "+", "=": self.bridge.notify(.imageGesture, payload: ["scale": 1.25])
        case "-": self.bridge.notify(.imageGesture, payload: ["scale": 0.8])
        case "0": self.bridge.notify(.imageGesture, payload: ["action": "fit"])
        default: return event
        }
        return nil
      }
      let location = web.convert(event.locationInWindow, from: nil)
      guard web.bounds.contains(location) else { return event }
      // NSEvent differentiates a trackpad (including momentum) from
      // a notched wheel. Horizontal movement must never alter the scale.
      let factor: CGFloat
      if event.type == .scrollWheel {
        if event.hasPreciseScrollingDeltas || event.scrollingDeltaX != 0
          || !event.phase.isEmpty || !event.momentumPhase.isEmpty
        {
          self.bridge.notify(
            .imageGesture,
            payload: [
              "action": "pan", "x": event.scrollingDeltaX, "y": event.scrollingDeltaY,
            ])
          return nil
        }
        factor = pow(1.06, max(-4, min(4, event.scrollingDeltaY)))
      } else {
        factor = 1 + event.magnification
      }
      self.bridge.notify(
        .imageGesture,
        payload: [
          "scale": factor, "x": location.x,
          "y": web.isFlipped ? location.y : web.bounds.height - location.y,
        ])
      return nil
    }
    var parts = URLComponents(url: page, resolvingAgainstBaseURL: false)
    parts?.query = "lang=\(SettingsStore.launchWebLocale)"
    web.loadFileURL(parts?.url ?? page, allowingReadAccessTo: page.deletingLastPathComponent())
  }

  func close() {
    guard let web = viewer else { return }
    let window = web.window
    if let monitor { NSEvent.removeMonitor(monitor) }
    monitor = nil
    bridge.detach()
    bridge = WebBridge()
    web.stopLoading()
    web.removeFromSuperview()
    viewer = nil
    if let previous = previousResponder as? NSView, previous.window === window {
      window?.makeFirstResponder(previous)
    }
    previousResponder = nil
    didClose?()
    didClose = nil
  }

  func webView(
    _ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!,
    withError error: Error
  ) {
    if webView === viewer { close() }
  }

  func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
    if webView === viewer { close() }
  }

  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
    if webView === viewer { close() }
  }

  // Local actions share the same path boundary as the image loader. For
  // remote images WebKit already provides Copy Image and Copy Image Address.
  static func imageFile(_ source: String, roots: [URL]) -> URL? {
    guard let url = URL(string: source), url.scheme == LocalFileSchemeHandler.scheme,
      url.host?.isEmpty != false, url.path.hasPrefix("/")
    else { return nil }
    let file = URL(fileURLWithPath: url.path).standardizedFileURL.resolvingSymlinksInPath()
    guard LocalFileSchemeHandler.isAllowed(file, roots: roots),
      UTType(filenameExtension: file.pathExtension)?.conforms(to: .image) == true,
      (try? file.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true
    else { return nil }
    return file
  }

  func showMenu(_ payload: [String: Any], roots: [URL]) {
    guard let src = payload["src"] as? String, let file = Self.imageFile(src, roots: roots) else {
      return
    }
    let menu = NSMenu()
    for (title, symbol, action) in [
      (String(localized: "复制图片"), "doc.on.doc", #selector(copyImage(_:))),
      (String(localized: "复制路径"), "link", #selector(copyPath(_:))),
      (String(localized: "在 Finder 中显示"), "folder", #selector(revealImage(_:))),
    ] {
      let item = menu.addItem(withTitle: title, action: action, keyEquivalent: "")
      item.image = NSImage(systemSymbolName: symbol, accessibilityDescription: nil)
      item.target = self
      item.representedObject = file
    }
    menu.popUp(positioning: nil, at: NSEvent.mouseLocation, in: nil)
  }

  @objc private func copyImage(_ item: NSMenuItem) {
    guard let file = item.representedObject as? URL, let image = NSImage(contentsOf: file) else {
      NSSound.beep()
      return
    }
    NSPasteboard.general.clearContents()
    NSPasteboard.general.writeObjects([image])
  }

  @objc private func copyPath(_ item: NSMenuItem) {
    guard let file = item.representedObject as? URL else { return }
    NSPasteboard.general.clearContents()
    NSPasteboard.general.setString(file.path, forType: .string)
  }

  @objc private func revealImage(_ item: NSMenuItem) {
    guard let file = item.representedObject as? URL else { return }
    NSWorkspace.shared.activateFileViewerSelecting([file])
  }
}
