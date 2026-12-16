import AppKit
import WebKit
import PDFKit
import os

/// Markdown 导出流程（FR-2.9）：内核渲染独立 HTML → HTML 直接写盘 / 离屏 WKWebView 转 PDF。
/// 导出入口：工具栏导出菜单（对齐设计稿 #btnExport）与文件菜单。
@MainActor
enum MarkdownExportFlow {
  enum Format {
    case pdf
    case html

    var title: String {
      switch self {
      case .pdf: String(localized: "导出为 PDF")
      case .html: String(localized: "导出为 HTML")
      }
    }

    var fileExtension: String {
      switch self {
      case .pdf: "pdf"
      case .html: "html"
      }
    }
  }

  static func run(_ format: Format, store: EditorStore, workspaceRoot: URL? = nil) {
    // 独立离屏导出会话（与活体内核解耦）；文本/基准目录直接取自已同步的 EditorStore
    let session = MarkdownExportSession()
    session.exportHTML(
      text: store.text,
      baseURL: store.currentFileURL?.deletingLastPathComponent(),
      workspaceRoot: workspaceRoot
    ) { html, title in
      guard let html, !html.isEmpty else {
        alert(title: String(localized: "导出失败"), message: session.failureReason ?? String(localized: "渲染结果为空或内核超时，请稍后再试。"))
        return
      }
      presentSavePanel(format: format, suggestedName: title ?? String(localized: "导出")) { url in
        switch format {
        case .html:
          writeHTML(html, to: url)
        case .pdf:
          MarkdownPDFGenerator().generate(
            html: html,
            to: url
          )
        }
      }
    }
  }

  // MARK: - 内部

  private static func presentSavePanel(format: Format, suggestedName: String, action: (URL) -> Void) {
    let panel = NSSavePanel()
    panel.title = format.title
    panel.nameFieldStringValue = "\(suggestedName).\(format.fileExtension)"
    guard panel.runModal() == .OK, let url = panel.url else { return }
    action(url)
  }

  private static func writeHTML(_ html: String, to url: URL) {
    do {
      try html.write(to: url, atomically: true, encoding: .utf8)
      Logger.editor.info("已导出 HTML: \(url.lastPathComponent, privacy: .public)")
    } catch {
      Logger.editor.error("导出 HTML 失败 \(url.path, privacy: .public): \(error.localizedDescription, privacy: .public)")
      alert(title: String(localized: "导出失败"), message: error.localizedDescription)
    }
  }

  static func alert(title: String, message: String) {
    let alert = NSAlert()
    alert.messageText = title
    alert.informativeText = message
    alert.alertStyle = .warning
    alert.runModal()
  }
}

/// 离屏 WKWebView 渲染导出的 HTML 并转 PDF（排版与编辑态渲染一致，FR-2.9 验收）。
/// 图片与公式字体已自包含，打印临时文件只写应用自己的临时目录。
@MainActor
final class MarkdownPDFGenerator: NSObject, WKNavigationDelegate {
  private let webView = WKWebView(frame: NSRect(x: 0, y: 0, width: 595, height: 842))
  private var tempFile: URL?
  private var outputURL: URL?

  /// 渲染并写出 PDF；失败弹提示。调用方无需持有本对象（自保持至完成）。
  func generate(html: String, to output: URL) {
    let dir = FileManager.default.temporaryDirectory
    let temp = dir.appendingPathComponent(".markpdf-export-\(UUID().uuidString).html")
    do {
      try html.write(to: temp, atomically: true, encoding: .utf8)
    } catch {
      MarkdownExportFlow.alert(title: String(localized: "导出失败"), message: error.localizedDescription)
      return
    }
    tempFile = temp
    outputURL = output
    webView.navigationDelegate = self
    webView.loadFileURL(temp, allowingReadAccessTo: temp)
    // 自保持：delegate 引用链维持到完成
    MarkdownPDFGeneratorPool.retain(self)
  }

  nonisolated func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    Task { @MainActor in
      finish()
    }
  }

  nonisolated func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
    Task { @MainActor in
      fail(error)
    }
  }

  nonisolated func webView(
    _ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error
  ) {
    Task { @MainActor in
      fail(error)
    }
  }

  /// NSPrintOperation may report an unbounded range of blank pages on newer WebKit.
  /// Lay out explicit A4 sheets and request exactly one vector PDF page per sheet.
  private func finish() {
    guard let scriptURL = Bundle.main.url(forResource: "print", withExtension: "js", subdirectory: "dist"),
      let script = try? String(contentsOf: scriptURL, encoding: .utf8), let outputURL else {
      return fail(CocoaError(.fileReadUnknown))
    }
    Task { @MainActor in
      do {
        let pages: Int = try await withCheckedThrowingContinuation { continuation in
          webView.callAsyncJavaScript(script, arguments: [:], in: nil, in: .page) { result in
            switch result {
            case .success(let count as Int) where count > 0: continuation.resume(returning: count)
            case .failure(let error): continuation.resume(throwing: error)
            default: continuation.resume(throwing: CocoaError(.fileReadCorruptFile))
            }
          }
        }
        let pdf = PDFDocument()
        for index in 0..<pages {
          let config = WKPDFConfiguration()
          config.rect = CGRect(x: 0, y: CGFloat(index * 842), width: 595, height: 842)
          let bytes = try await webView.pdf(configuration: config)
          guard let slice = PDFDocument(data: bytes), let page = slice.page(at: 0) else {
            throw CocoaError(.fileReadCorruptFile)
          }
          pdf.insert(page, at: index)
        }
        guard let data = pdf.dataRepresentation() else { throw CocoaError(.fileWriteUnknown) }
        try data.write(to: outputURL, options: .atomic)
        cleanup()
      } catch { fail(error) }
    }
  }

  private func fail(_ error: Error) {
    MarkdownExportFlow.alert(title: String(localized: "导出失败"), message: error.localizedDescription)
    cleanup()
  }

  private func cleanup() {
    if let tempFile {
      try? FileManager.default.removeItem(at: tempFile)
    }
    tempFile = nil
    outputURL = nil
    MarkdownPDFGeneratorPool.release(self)
  }
}

/// 生成器生命周期池（ delegate 链路外的显式自保持）
@MainActor
private enum MarkdownPDFGeneratorPool {
  private static var active: [ObjectIdentifier: MarkdownPDFGenerator] = [:]

  static func retain(_ generator: MarkdownPDFGenerator) {
    active[ObjectIdentifier(generator)] = generator
  }

  static func release(_ generator: MarkdownPDFGenerator) {
    active.removeValue(forKey: ObjectIdentifier(generator))
  }
}
