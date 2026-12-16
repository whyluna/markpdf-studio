import PDFKit
import SwiftUI

/// PDF 侧栏（FR-3.3/4.5）：缩略图 / 书签（文档大纲 + 用户书签）/ 标注列表。
/// 视图选择器由右栏标题行持有，切换 AI 后保留选中的 PDF 工具。
struct PDFSidebarView: View {
  let url: URL
  @EnvironmentObject private var pdfStore: PDFReaderStore
  @EnvironmentObject private var bookmarksStore: PDFBookmarksStore
  let segment: Segment

  init(url: URL, segment: Segment = .bookmarks) {
    self.url = url
    self.segment = segment
  }

  enum Segment: String, CaseIterable, Identifiable {
    case bookmarks
    case thumbnails
    case annotations
    case references
    var id: String { rawValue }

    var title: String {
      switch self {
      case .thumbnails: String(localized: "缩略图")
      case .bookmarks: String(localized: "目录")
      case .annotations: String(localized: "标注")
      case .references: String(localized: "引用")
      }
    }
  }

  var body: some View {
    VStack(spacing: 0) {
      switch segment {
      case .thumbnails:
        PDFThumbnailListView()
      case .bookmarks:
        bookmarkContent
      case .annotations:
        AnnotationListView()
      case .references:
        // 反向链接（FR-5.4）：当前 PDF 被哪些 md 引用
        BacklinksPanelView(target: url)
      }
    }
  }

  // MARK: - 目录（文档大纲 + 用户书签）

  private var outlineEntries: [PDFOutlineIndex.Entry] { pdfStore.outlineIndex?.entries ?? [] }

  private var bookmarkContent: some View {
    ScrollViewReader { proxy in
      ScrollView {
        LazyVStack(alignment: .leading, spacing: 0) {
          if !outlineEntries.isEmpty {
            sectionTitle(pdfStore.outlineIndex?.source == .linkedContents
              ? String(localized: "目录（从目录页提取）") : String(localized: "文档大纲"))
            ForEach(outlineEntries) { entry in
              PDFOutlineRow(
                entry: entry,
                isActive: entry.id == activeOutlineEntryID
              ) {
                pdfStore.go(to: entry)
              }
            }
          } else {
            Text(pdfStore.lastError != nil ? String(localized: "目录暂不可用")
              : (pdfStore.outlineIndex == nil ? String(localized: "正在读取目录…")
                : String(localized: "此 PDF 未包含可用目录")))
              .font(.system(size: AppTypography.secondary))
              .foregroundStyle(.secondary)
              .padding(.horizontal, 8)
              .padding(.vertical, 6)
            if pdfStore.outlineIndex != nil {
              Text("未找到内嵌目录或可提取的目录页链接，可使用缩略图或添加书签。")
                .font(.system(size: AppTypography.metadata))
                .foregroundStyle(.secondary)
                .padding(.horizontal, 8)
                .padding(.bottom, 8)
            }
          }
          sectionTitle(String(localized: "我的书签"))
          Button {
            // 加载窗口期（异步解析未完成）currentPage 为 0：0 页书签永远跳不到
            //（goTo 有 page>=1 防护），不得产生死书签（Bug 修复 4）
            guard Self.isBookmarkablePage(pdfStore.currentPage) else { return }
            bookmarksStore.toggle(page: pdfStore.currentPage, for: url)
          } label: {
            Label(
              bookmarksStore.contains(page: pdfStore.currentPage, for: url) ? String(localized: "移除当前页书签") : String(localized: "书签当前页"),
              systemImage: bookmarksStore.contains(page: pdfStore.currentPage, for: url) ? "bookmark.fill" : "bookmark"
            )
            .font(.callout)
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
          }
          .buttonStyle(.plain)
          .foregroundStyle(Color.accentColor)
          .disabled(!Self.isBookmarkablePage(pdfStore.currentPage))
          let pages = bookmarksStore.pages(for: url)
          if pages.isEmpty {
            Text("暂无书签")
              .font(.callout)
              .foregroundStyle(.secondary)
              .padding(.horizontal, 10)
              .padding(.vertical, 4)
          } else {
            ForEach(pages, id: \.self) { page in
              BookmarkRow(page: page) {
                pdfStore.goTo(page: page)
              } onDelete: {
                bookmarksStore.remove(page: page, for: url)
              }
            }
          }
        }
        .padding(8)
      }
      .onAppear {
        // 段切换重建 ScrollView 后回到当前节（否则回到文档开头）
        if let activeID = activeOutlineEntryID {
          proxy.scrollTo(activeID)
        }
      }
      .onChange(of: pdfStore.outlineIndex) { _, _ in
        // 切标签/换文档：等行重建与阅读位置恢复落定后滚到当前节
        //（异步解析 + currentPage 回写分几步完成，同步滚会打到旧位置）
        DispatchQueue.main.async {
          if let activeID = activeOutlineEntryID {
            proxy.scrollTo(activeID)
          }
        }
      }
      // Keep highlighting live, but follow only the last section of a fast fling.
      .task(id: activeOutlineEntryID) {
        guard let activeID = activeOutlineEntryID else { return }
        do { try await Task.sleep(for: .milliseconds(90)) } catch { return }
        guard !Task.isCancelled else { return }
        proxy.scrollTo(activeID)
      }
    }
  }

  /// 当前阅读页所属大纲条目（最后一个目标页 ≤ 当前页的条目）
  private var activeOutlineEntryID: Int? {
    // 容器节点没有目标页，不能用 .max 占位破坏二分查找的有序前提。
    outlineEntries.last(where: { entry in
      entry.page.map { $0 <= pdfStore.currentPage } ?? false
    })?.id
  }

  private func sectionTitle(_ title: String) -> some View {
    Text(title)
      .font(.system(size: AppTypography.secondary))
      .fontWeight(.semibold)
      .foregroundStyle(.tertiary)
      .padding(.horizontal, 6)
      .padding(.top, 6)
      .padding(.bottom, 4)
  }

  /// 可加书签的页码判定（Bug 修复 4）：异步加载完成前 currentPage == 0，
  /// 0 页书签永远跳不到（goTo 有 page>=1 防护）
  static func isBookmarkablePage(_ page: Int) -> Bool {
    page >= 1
  }
}

// MARK: - 文档大纲行（扁平条目 + 当前节高亮）

private struct PDFOutlineRow: View {
  let entry: PDFOutlineIndex.Entry
  let isActive: Bool
  let onJump: () -> Void
  @State private var isHovered = false

  var body: some View {
    Button(action: onJump) {
      Text(entry.title.isEmpty ? String(localized: "未命名") : entry.title)
        .font(.system(size: AppTypography.primary))
        .fontWeight(isActive ? .semibold : .regular)
        .foregroundStyle(isActive ? Color.accentColor : Color.primary)
        .lineLimit(1)
        .truncationMode(.tail)
        .padding(.leading, CGFloat(entry.level) * 14)
        .padding(.horizontal, 8)
        .padding(.vertical, 5)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
          isActive
            ? Color.accentColor.opacity(0.12)
            : (isHovered ? Color.primary.opacity(0.05) : Color.clear),
          in: RoundedRectangle(cornerRadius: 6)
        )
        // Button(.plain) 的默认命中区会退回文字内容；用整行矩形保证
        // 大纲标题右侧空白同样响应 hover 与跳转。
        .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .frame(maxWidth: .infinity, alignment: .leading)
    .onHover { isHovered = $0 }
  }
}

// MARK: - 用户书签行

private struct BookmarkRow: View {
  let page: Int
  let onJump: () -> Void
  let onDelete: () -> Void
  @State private var isHovered = false

  var body: some View {
    HStack {
      Button(action: onJump) {
        HStack {
          Image(systemName: "bookmark.fill")
            .foregroundStyle(Color.accentColor)
          Text("第 \(page) 页")
            .font(.system(size: AppTypography.primary))
          Spacer()
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 5)
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      if isHovered {
        Button(action: onDelete) {
          Image(systemName: "xmark")
            .font(.caption)
            .foregroundStyle(.secondary)
        }
        .buttonStyle(.plain)
        .padding(.trailing, 8)
      }
    }
    .background(isHovered ? Color.primary.opacity(0.05) : Color.clear, in: RoundedRectangle(cornerRadius: 6))
    .onHover { isHovered = $0 }
  }
}

// MARK: - 缩略图（自绘列表）

/// 自绘缩略图列表：原生 PDFThumbnailView 依赖 `currentPage`/`PDFViewPageChanged`，
/// 二者在连续滚动中都不更新（实测日志确认），观感是「滚动停稳一秒后缩略图才跳」。
/// 自绘列表由 Store 的 currentPage（滚动实时跟页直写）驱动：实时高亮 + 滚到当前页
private struct PDFThumbnailListView: View {
  @EnvironmentObject private var pdfStore: PDFReaderStore
  @StateObject private var cache = ThumbnailCache()

  private var document: PDFDocument? { pdfStore.pdfView?.document }
  /// 文档标识（换文档后缓存键与单元任务随之失效）：
  /// 用文档 URL 而非 ObjectIdentifier——后者地址复用即串档显示旧文档缩略图
  private var docKey: String {
    document?.documentURL?.path ?? "none"
  }

  var body: some View {
    ScrollViewReader { proxy in
      ScrollView {
        LazyVStack(spacing: 12) {
          if let document, pdfStore.pageCount > 0 {
            ForEach(1...pdfStore.pageCount, id: \.self) { page in
              ThumbnailCell(
                pageNumber: page,
                isCurrent: page == pdfStore.currentPage,
                taskKey: "\(docKey)-\(page)",
                loadImage: { await cache.image(pageIndex: page - 1, docKey: docKey, in: document) },
                onTap: { pdfStore.goTo(page: page) }
              )
              .id(page)
            }
          }
        }
        .padding(.vertical, 12)
        .frame(maxWidth: .infinity)
      }
      .task(id: pdfStore.currentPage) {
        let page = pdfStore.currentPage
        guard page > 0 else { return }
        do { try await Task.sleep(for: .milliseconds(90)) } catch { return }
        guard !Task.isCancelled, page == pdfStore.currentPage else { return }
        proxy.scrollTo(page)
      }
    }
  }
}

/// 单页缩略图（懒加载 + 当前页高亮）
private struct ThumbnailCell: View {
  let pageNumber: Int
  let isCurrent: Bool
  /// 图片加载任务标识（文档 + 页码；换文档后触发重载）
  let taskKey: String
  let loadImage: () async -> NSImage?
  let onTap: () -> Void
  @State private var image: NSImage?

  var body: some View {
    VStack(spacing: 4) {
      Group {
        if let image {
          Image(nsImage: image)
            .resizable()
            .scaledToFit()
        } else {
          Rectangle()
            .fill(Color.primary.opacity(0.04))
            .aspectRatio(0.72, contentMode: .fit)
        }
      }
      // The placeholder and the loaded image must occupy the same scroll extent.
      .frame(width: 116, height: 161)
      .background(Color.white)
      .shadow(color: .black.opacity(0.10), radius: 3, y: 1)
      .overlay(
        RoundedRectangle(cornerRadius: 3)
          .stroke(
            isCurrent ? Color.accentColor : Color.primary.opacity(0.15),
            lineWidth: isCurrent ? 2 : 0.5
          )
      )
      Text("\(pageNumber)")
        .font(.system(size: AppTypography.secondary))
        .fontWeight(isCurrent ? .semibold : .regular)
        .foregroundStyle(isCurrent ? Color.accentColor : Color.secondary)
    }
    .contentShape(Rectangle())
    .onTapGesture(perform: onTap)
    .task(id: taskKey) {
      // 换文档后同页码单元先清旧图（残影）：新图回来前显示占位而非上一文档的页面
      image = nil
      image = await loadImage()
    }
  }
}

/// 缩略图缓存：后台生成（237 页级文档不能在主线程逐页渲染），按文档+页码缓存。
/// 容量 FIFO 上限 + 换文档清空：237 页滚一遍 ~250MB 位图不再无界驻留
@MainActor
private final class ThumbnailCache: ObservableObject {
  private var images: [String: NSImage] = [:]
  private var order: [String] = []
  /// 缓存页数上限（约 80 页 × ~1MB）
  private let limit = 80
  private var currentDocKey = ""

  func image(pageIndex: Int, docKey: String, in document: PDFDocument) async -> NSImage? {
    // 换文档清空：旧文档位图不驻留
    if docKey != currentDocKey {
      images.removeAll()
      order.removeAll()
      currentDocKey = docKey
    }
    let key = "\(docKey)-\(pageIndex)"
    if let hit = images[key] { return hit }
    guard let page = document.page(at: pageIndex) else { return nil }
    // 2x 尺寸供 Retina 显示（展示宽 116pt）
    let image = await Task.detached(priority: .utility) {
      page.thumbnail(of: NSSize(width: 232, height: 320), for: .cropBox)
    }.value
    // 等待期间换了文档：旧文档位图不进新文档的缓存（也不占 FIFO 名额）
    guard docKey == currentDocKey else { return image }
    // 同 key 并发双渲染都去重：只在首次插入时占 FIFO 名额，否则旧键会被重复计数误逐出新图
    if images[key] == nil { order.append(key) }
    images[key] = image
    if order.count > limit, let evicted = order.first {
      order.removeFirst()
      images.removeValue(forKey: evicted)
    }
    return image
  }
}

#Preview {
  PDFSidebarView(url: URL(fileURLWithPath: "/tmp/demo.pdf"), segment: .bookmarks)
    .environmentObject(PDFReaderStore())
    .environmentObject(PDFBookmarksStore())
    .environmentObject(PDFAnnotationStore())
    .frame(width: 266, height: 480)
}

struct PDFSidebarPicker: View {
  @Binding var segment: PDFSidebarView.Segment
  @EnvironmentObject private var annotations: PDFAnnotationStore

  var body: some View {
    Picker("面板", selection: $segment) {
      ForEach(PDFSidebarView.Segment.allCases) { item in
        switch item {
        case .bookmarks: Text("大纲与书签").tag(item)
        case .annotations: Text("标注 \(annotations.annotationItemsSnapshot.count)").tag(item)
        default: Text(item.title).tag(item)
        }
      }
    }
    .labelsHidden()
    .pickerStyle(.menu)
    .controlSize(.small)
    .fixedSize()
  }
}
