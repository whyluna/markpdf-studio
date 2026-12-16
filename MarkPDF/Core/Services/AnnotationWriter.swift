import Foundation
import PDFKit

/// 标注写回错误（FR-4.6）
enum AnnotationWriteError: LocalizedError {
  case writeFailed

  var errorDescription: String? {
    switch self {
    case .writeFailed: String(localized: "PDF 写回失败")
    }
  }
}

/// 标注写回服务（FR-4.6）：把标注写回原文件。
/// 写回前自动创建一次性 `.bak` 备份；原子写入，异常中断不产生半截文件。
/// 协议化（开发规范 §3.2）：测试可注入 mock。
///
/// 两段式：`snapshot` 在主线程把标注收成纯数据（毫秒级），`commit` 在后台串行队列
/// 自己开一份私有文档落盘。这么分是因为 `PDFDocument.dataRepresentation()` 会把每一页
/// 重新绘制一遍（采样实锤 0.4~1.5s，一半耗在嵌入字体按 glyph 名查找抛 C++ 异常的栈展开），
/// 放主线程就是每次标注动作后的整秒卡顿；而 PDFKit 对象不能跨线程共享，
/// 后台必须用主线程从不触碰的独立对象图
protocol AnnotationWriter: Sendable {
  /// 主线程：把文档里需要落盘的标注收成纯数据
  func snapshot(document: PDFDocument) throws -> [SidecarAnnotationStorage.Entry]
  /// 后台串行队列：按快照落盘
  func commit(_ entries: [SidecarAnnotationStorage.Entry], to url: URL) throws
}

extension AnnotationWriter {
  /// 同步写回（切换文件 / 关窗 / 退出的兜底路径）
  func writeBack(document: PDFDocument, to url: URL) throws {
    try commit(snapshot(document: document), to: url)
  }
}

final class LiveAnnotationWriter: AnnotationWriter, @unchecked Sendable {
  private let fm: FileManager

  /// - Parameter fileManager: 可注入子类模拟文件系统失败（降级路径回归测试用）
  init(fileManager: FileManager = .default) {
    self.fm = fileManager
  }

  /// 只取本应用管理的标注：PDF 自带的超链接/表单域/图形标注原样留在文件里，
  /// 不经重建流程（重建只保 bounds/颜色/内容，会丢掉它们的动作与外观流）
  func snapshot(document: PDFDocument) throws -> [SidecarAnnotationStorage.Entry] {
    SidecarAnnotationStorage.entries(for: document) { $0.isAppManaged }
  }

  func commit(_ entries: [SidecarAnnotationStorage.Entry], to url: URL) throws {
    // 1. 一次性 .bak：仅首次写回前创建，保留原始文件
    let bakURL = url.appendingPathExtension("bak")
    if !fm.fileExists(atPath: bakURL.path) {
      try fm.copyItem(at: url, to: bakURL)
    }
    // 2. 私有副本：从磁盘现状重开一份，摘掉上次写进去的本应用标注后按快照重放。
    // 「先摘再放」保证反复写回不重复堆积，删除也能落地；其余标注（超链接等）原样保留
    guard let document = PDFDocument(url: url) else {
      throw AnnotationWriteError.writeFailed
    }
    for pageIndex in 0..<document.pageCount {
      guard let page = document.page(at: pageIndex) else { continue }
      for annotation in page.annotations where annotation.isAppManaged {
        page.removeAnnotation(annotation)
      }
      // 摘完后没有任何标注再引用的 Popup 伴侣即孤立（批注标记连带产生），一并清掉
      let referenced = Set(page.annotations.compactMap { $0.popup.map(ObjectIdentifier.init) })
      for annotation in page.annotations
      where annotation.isPopup && !referenced.contains(ObjectIdentifier(annotation)) {
        page.removeAnnotation(annotation)
      }
    }
    for (pageIndex, annotation) in SidecarAnnotationStorage.annotations(from: entries) {
      document.page(at: pageIndex)?.addAnnotation(annotation)
    }
    guard let data = document.dataRepresentation() else {
      throw AnnotationWriteError.writeFailed
    }
    // 3. Never unlink the live PDF as a fallback. If replacement is denied,
    // keep both the saved document and a complete, recoverable pending copy.
    let folder = url.deletingLastPathComponent()
    let preferred = folder.appendingPathComponent(".\(url.lastPathComponent).tmp")
    let tmpURL = fm.fileExists(atPath: preferred.path)
      ? folder.appendingPathComponent(".\(url.lastPathComponent).\(UUID().uuidString).tmp")
      : preferred
    try data.write(to: tmpURL, options: .withoutOverwriting)
    do {
      _ = try fm.replaceItemAt(url, withItemAt: tmpURL)
    } catch {
      // FileManager may consume or truncate the temporary file on failure.
      try data.write(to: tmpURL, options: .atomic)
      guard !fm.fileExists(atPath: url.path) else { throw error }
      try fm.moveItem(at: tmpURL, to: url)
    }
  }
}
