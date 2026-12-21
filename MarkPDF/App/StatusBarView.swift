import SwiftUI

/// 窗口状态栏（FR-3.2；对齐设计稿 .statusbar，高 29px）。
/// pdf 上下文：文件名 · 页码 + 缩放控件；md 上下文：编辑模式；右侧常驻 UTF-8。
struct StatusBarView: View {
  @EnvironmentObject private var tabStore: TabStore
  @EnvironmentObject private var pdfStore: PDFReaderStore
  @EnvironmentObject private var imageStore: ImagePreviewStore

  private var activeKind: FileNode.Kind? {
    tabStore.activeGroup.activeTab?.kind
  }

  var body: some View {
    HStack(spacing: 14) {
      if let tab = tabStore.activeGroup.activeTab, activeKind == .pdf {
        Text("\(tab.title) · 第 \(pdfStore.currentPage) / \(pdfStore.pageCount) 页")
      } else if let tab = tabStore.activeGroup.activeTab, activeKind == .image {
        Text(tab.title)
      }
      if let editor = tabStore.activeTextStore {
        if activeKind == .csv {
          CSVSaveIndicator(store: editor, session: editor.csvSession)
        } else {
          TextSaveIndicator(store: editor)
        }
      }
      Spacer()
      switch activeKind {
      case .pdf:
        Text("PDF · 阅读")
        zoomControls(scale: pdfStore.scale, onZoomIn: pdfStore.zoomIn, onZoomOut: pdfStore.zoomOut)
      case .csv:
        if let store = tabStore.activeCSVStore { CSVStatus(session: store.csvSession) }
      case .image:
        Text("图片 · 查看")
        zoomControls(scale: imageStore.scale, onZoomIn: imageStore.zoomIn, onZoomOut: imageStore.zoomOut)
      default:
        if let store = tabStore.activeEditorStore {
          MarkdownStatusView(store: store)
        } else {
          Text("Markdown · 所见即所得")
        }
      }
      if activeKind != .csv { Text("UTF-8") }
    }
    .font(.caption)
    .foregroundStyle(.secondary)
    .padding(.horizontal, 12)
    .frame(height: 29)
    .background(.bar)
    .overlay(alignment: .top) {
      Divider()
    }
  }

  /// 缩放控件（设计稿 #sb-zoom：− / 百分比 / +）
  private func zoomControls(scale: CGFloat, onZoomIn: @escaping () -> Void, onZoomOut: @escaping () -> Void) -> some View {
    HStack(spacing: 6) {
      Button(action: onZoomOut) {
        Text("−")
          .frame(width: 20, height: 20)
          .contentShape(Rectangle())
      }
      Text("\(Int((scale * 100).rounded()))%")
        .frame(minWidth: 44)
      Button(action: onZoomIn) {
        Text("+")
          .frame(width: 20, height: 20)
          .contentShape(Rectangle())
      }
    }
    .buttonStyle(.plain)
  }
}

/// Markdown 状态区（FR-2.8 字数 / 字符 / 预计阅读时长 + 编辑模式）：
/// 显式 @ObservedObject 注入 EditorStore——嵌套 ObservableObject 的变化不向上冒泡，
/// 由真正读它的子视图持有观测，击键后字数 / 切模式后文案即时刷新
private struct MarkdownStatusView: View {
  @ObservedObject var store: EditorStore

  @EnvironmentObject private var settings: SettingsStore
  @State private var details = false

  var body: some View {
    Button("\(store.stats.words.formatted()) 字 · 约 \(store.stats.readingMinutes) 分钟") { details.toggle() }
      .buttonStyle(.plain)
      .monospacedDigit()
      .popover(isPresented: $details) {
        VStack(alignment: .leading, spacing: 8) {
          Text("文档统计").font(.headline)
          Text("\(store.stats.characters.formatted()) 字符")
          Text("\(store.text.components(separatedBy: "\n").count) 行")
          Text("\(store.outline.count) 个标题")
        }.padding()
      }
    Text("Markdown · \(store.mode.title)")
    Button {
      settings.editorLayout = settings.editorLayout == .full ? .fixed : .full
    } label: {
      Label(settings.editorLayout.title, systemImage: "arrow.left.and.right")
    }.buttonStyle(.plain).help("切换全宽")
  }
}

private struct CSVStatus: View {
  @ObservedObject var session: CSVSession
  var body: some View {
    HStack(spacing: 10) {
      Text("\(session.format) · \(session.rows) 行 × \(session.columns) 列").monospacedDigit()
      Button(action: session.zoomOut) { Image(systemName: "minus") }.help("缩小")
      Button(action: session.resetZoom) { Text("\(Int((session.scale * 100).rounded()))%").monospacedDigit().frame(width: 42) }
        .help("实际大小")
      Button(action: session.zoomIn) { Image(systemName: "plus") }.help("放大")
    }.buttonStyle(.plain)
  }
}

private struct CSVSaveIndicator: View {
  let store: EditorStore
  @ObservedObject var session: CSVSession
  var body: some View {
    if session.editing {
      Label("正在编辑", systemImage: "pencil")
    } else {
      TextSaveIndicator(store: store)
    }
  }
}

private struct TextSaveIndicator: View {
  @ObservedObject var store: EditorStore
  var body: some View {
    if store.isLoading { Text("正在打开…") }
    else if store.hasUnsavedChanges {
      Label("未保存", systemImage: "circle.fill").foregroundStyle(.orange)
    } else if store.currentFileURL != nil {
      Label("已保存", systemImage: "checkmark")
    } else if store.lastError == nil { Text("草稿") }
  }
}

#Preview {
  StatusBarView()
    .environmentObject(TabStore())
    .environmentObject(SettingsStore())
    .environmentObject(PDFReaderStore())
    .environmentObject(ImagePreviewStore())
}
