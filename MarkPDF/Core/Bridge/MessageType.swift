import Foundation

/// 桥接消息类型（开发规范 §3.4：集中登记，禁止散点字符串）。
/// 新增消息类型须同步登记 Web 侧（Resources/Web/src）收发处。
enum BridgeMessageType: String {
  // native → web
  case setContent = "editor.setContent"
  case getContent = "editor.getContent"
  case setMode = "editor.setMode"
  case setTheme = "editor.setTheme"
  case insertAtCursor = "editor.insertAtCursor"
  case scrollToFragment = "editor.scrollToFragment"
  case scrollToLine = "editor.scrollToLine"
  /// mermaid 懒加载脚本供给地址（P1-4：file:// 动态 script 被拦，走 markpdf-file:// 协议）
  case setMermaidURL = "editor.setMermaidURL"
  /// 编辑器排版（FR-7.2：字体/字号/行高）
  case setTypography = "editor.setTypography"
  /// 打字机模式开关（FR-2.10）
  case setTypewriter = "editor.setTypewriter"
  /// 专注模式开关（FR-2.10）
  case setFocusMode = "editor.setFocusMode"
  /// 取当前选区（FR-AI.2；带 id 请求-响应，应答 {text, from, to}，无选区 text=""）
  case getSelection = "editor.getSelection"
  /// 替换选区（FR-AI.2；带 id 请求-响应，应答 {replaced}；空选区拒绝不落改动）
  case replaceSelection = "editor.replaceSelection"
  /// AI 写作提案应用（FR-AI.5；带 id 请求-响应，应答 {applied}）：
  /// 整文替换并单事务入撤销栈（与 setContent「换档重置历史」的语义区分，⌘Z 一步回）
  case applyEdits = "editor.applyEdits"
  /// AI 应用后高亮改动行（FR-AI.6；fire-and-forget）：任何文档变更即清除（继续输入淡出）
  case highlightLines = "editor.highlightLines"

  // web → native
  case ready = "editor.ready"
  case contentChanged = "editor.contentChanged"
  case outline = "editor.outline"
  case openLink = "editor.openLink"
  case cursor = "editor.cursor"
  /// 粘贴/拖拽图片存盘请求（FR-2.5；带 id 请求-响应，应答 {path} 或 {error}）
  case saveImage = "editor.saveImage"
  case previewImages = "editor.previewImages"
  case closeImagePreview = "editor.closeImagePreview"
  case imageMenu = "editor.imageMenu"
  case imageGesture = "editor.imageGesture"
  case tableRequest = "editor.tableRequest"
  case csvState = "editor.csvState"
  case csvFocus = "editor.csvFocus"
  case csvZoom = "editor.csvZoom"
  case csvCommand = "editor.csvCommand"
  case csvCopy = "editor.csvCopy"
  /// 导出 HTML 请求（FR-2.9；带 id 请求-响应，应答 {title, html}）
  case exportImage = "editor.exportImage"
  case exportHTML = "editor.exportHTML"
}
