// 导出独立可分享 HTML（FR-2.9）
// 原理：用阅读模式配置（wysiwyg alwaysRender）离屏重渲染当前文档，
// 取 .cm-content 的 innerHTML，连同页面上的样式（内联 <style> + editor.css 链接）
// 包成独立 HTML 文档。渲染逻辑依赖 DOM/CM，纯函数部分（标题提取、图片重写、
// HTML 包装）单独导出便于 vitest 单测。
import { EditorView } from "@codemirror/view";
import { EditorState } from "@codemirror/state";
import { forceParsing } from "@codemirror/language";
import { t } from "./strings.js";
import { slugifyHeading } from "./extended.js";
import * as Bridge from "./bridge.js";

/* ---------- 标题提取 ---------- */

// 行内标记 → 纯文本（用于 <title>）：去强调/代码/高亮/删除线标记，[text](url) → text
function plainText(md) {
  return md
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/(\*\*|__|\*|_|~~|==|`)/g, "")
    .trim();
}

/**
 * 取文档第一个 ATX / Setext 标题文本作为导出标题（跳过代码块），无标题用默认名
 */
export function extractTitle(docText) {
  const lines = docText.split("\n");
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*(`{3,}|~{3,})/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    // CommonMark：闭合 # 序列须前导空格、且之后只允许空白（"# C#" 的 # 属标题文本）
    const atx = /^\s{0,3}#{1,6}\s+(.+?)(?:\s+#+)?\s*$/.exec(line);
    if (atx) return plainText(atx[1]) || t("exportFallbackTitle");
    // Setext：文本行 + === / --- 下划线
    if (line.trim() && i + 1 < lines.length && /^\s{0,3}(=+|-+)\s*$/.test(lines[i + 1])) {
      return plainText(line) || t("exportFallbackTitle");
    }
  }
  return t("exportFallbackTitle");
}

/* ---------- 图片链接重写 ---------- */

/**
 * markpdf-file://host/abs/path（WKWebView 自定义协议绝对地址）→ 可分享地址：
 * 位于 baseURL 目录内 → 相对路径；目录外 → file:///abs/path 绝对形式；
 * 其余 src（相对路径 / http(s) / data: 等）原样保留。
 */
export function rewriteImgSrc(src, baseURL) {
  if (!src || !src.startsWith("markpdf-file://")) return src;
  let abs;
  try {
    abs = new URL(src).pathname;
  } catch {
    return src;
  }
  try {
    if (baseURL) {
      let basePath = new URL(baseURL).pathname;
      if (!basePath.endsWith("/")) basePath += "/";
      if (abs.startsWith(basePath) && abs.length > basePath.length) {
        return abs.slice(basePath.length);
      }
    }
  } catch {
    return src;
  }
  return "file://" + abs;
}

/* ---------- 样式收集与 HTML 包装 ---------- */

// 收集页面样式：内联 <style> 文本（含主题变量/装饰样式与 CM 注入的主题样式）+ 外部样式表
// 绝对地址（el.href 属性：App 内为 file:// bundle 路径；getAttribute 是源码里的相对路径，不能用）
export function collectPageStyles(doc = document) {
  const inlineStyles = [...doc.querySelectorAll("style")].map((el) => el.textContent ?? "");
  const cssHrefs = [...doc.querySelectorAll('link[rel="stylesheet"]')]
    .map((el) => el.href)
    .filter(Boolean);
  return { inlineStyles, cssHrefs };
}

// 双引号也要转义：本函数用于 href/data-theme/class 等属性值插值，裸 " 会截断属性
const escapeHTML = (s) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * 包成独立 HTML 文档。cm-editor/cm-scroller/cm-content 外壳让收集到的
 * CM 主题与装饰样式（.cm-content 的 maxWidth/padding 等）在导出页中生效；
 * classes 为临时 view 的真实类名（含主题 hash 类，否则 CM 注入的主题样式全部落空——
 * 此前裸 cm-editor 外壳导致导出回退到 CM 默认 monospace 主题）。
 */
export function buildExportHTML({ title, theme, inlineStyles, cssHrefs, contentHTML, classes }) {
  const styles = inlineStyles.map((s) => `<style>\n${s}\n</style>`).join("\n");
  const links = cssHrefs.map((h) => `<link rel="stylesheet" href="${escapeHTML(h)}">`).join("\n");
  const editorClass = classes?.editor || "cm-editor";
  const scrollerClass = classes?.scroller || "cm-scroller";
  const contentClass = classes?.content || "cm-content";
  // 导出页整页流式布局（编辑器壳是内滚动容器，导出文档应整页滚动，否则 body 只有一屏高）
  const exportOverrides = `
html, body { margin: 0; height: auto !important; display: block; }
.cm-content { white-space: pre-wrap; }
.cm-link, .cm-toc-item, .cm-footnote-ref, .cm-footnote-backref { cursor: pointer; }
.cm-toc-item { display: block; text-decoration: none; }
.cm-editor .cm-scroller { display:block; }
.cm-content .code-language:after { display:none; }
@media print { .cm-editor .cm-scroller {overflow:visible!important} }
.cm-editor, .cm-scroller { height: auto !important; overflow-y: visible !important; }
.cm-scroller { overflow-x: auto; }
`;
  return `<!DOCTYPE html>
<html data-theme="${escapeHTML(theme)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="script-src 'none'; object-src 'none'; base-uri 'none'">
<title>${escapeHTML(title)}</title>
${styles}
${links}
<style>${exportOverrides}</style>
</head>
<body>
<div class="${escapeHTML(editorClass)}"><div class="${escapeHTML(scrollerClass)}"><div class="${escapeHTML(contentClass)}">${contentHTML}</div></div></div>
</body>
</html>`;
}

/* ---------- 离屏渲染 ---------- */

function asAnchor(node, href) {
  if (!href || /[\x00-\x1f]/.test(href) || (/^[a-z][\w+.-]*:/i.test(href.trim()) && !/^(https?:|mailto:)/i.test(href.trim()))) return;
  const link = document.createElement("a");
  link.className = node.className;
  link.style.cssText = node.style.cssText;
  if (node.id) link.id = node.id;
  link.setAttribute("href", href);
  link.append(...node.childNodes);
  node.replaceWith(link);
}

async function prepareExport(root) {
  const all = selector => [...root.querySelectorAll(selector)];
  await Promise.all(all(".cm-mermaid").map(el => el.renderComplete));
  if (root.querySelector(".cm-mermaid:not(.cm-mermaid-done)")) throw Error("Mermaid");
  const images = new Map();
  await Promise.all(all("img.cm-rendered-image").map(async img => {
    const src = img.originalSource || img.getAttribute("src");
    if (!src) throw Error("Missing image");
    if (!src?.startsWith("markpdf-file:")) return;
    if (!images.has(src)) images.set(src, Bridge.request("editor.exportImage", { src }));
    const data = await images.get(src);
    if (!data?.src) throw Error("Unreadable local image");
    img.src = data.src;
  }));
  if (root.querySelector(".cm-image-broken")) throw Error("Missing image");
  // Transform a detached clone. The active CodeMirror observer must never see these edits.
  const copy = root.cloneNode(true);
  for (const frame of copy.querySelectorAll(".cm-image-frame")) {
    const img = frame.querySelector("img");
    if (!img) throw Error("Missing image");
    for (const name of ["tabindex", "role", "aria-label", "title", "draggable"]) img.removeAttribute(name);
    frame.replaceWith(img);
  }
  const lineIDs = new Map();
  const ids = new Set();
  for (const a of copy.querySelectorAll("[data-anchor]")) {
    if (!ids.has(a.dataset.anchor)) a.id = a.dataset.anchor;
    ids.add(a.dataset.anchor);
  }
  for (const h of copy.querySelectorAll("[data-heading-line]")) {
    const base = slugifyHeading(h.textContent) || "heading";
    let id = base;
    for (let i = 1; ids.has(id); i++) id = base + "-" + i;
    h.id = id;
    ids.add(id);
    lineIDs.set(h.dataset.headingLine, id);
  }
  for (const link of copy.querySelectorAll("[data-link-url]")) asAnchor(link, link.dataset.linkUrl);
  for (const toc of copy.querySelectorAll(".cm-toc-item")) {
    if (lineIDs.has(toc.dataset.line)) asAnchor(toc, "#" + lineIDs.get(toc.dataset.line));
  }
  for (const def of copy.querySelectorAll("[data-definition]")) {
    const key = def.dataset.definition;
    def.id = "fn-" + key;
    let index = 0;
    for (const ref of copy.querySelectorAll("[data-note]")) {
      if (ref.dataset.note !== key) continue;
      ref.id = "fnref-" + key + "-" + (++index);
      asAnchor(ref, "#" + def.id);
    }
    const back = def.querySelector(".cm-footnote-backref");
    if (back && index) asAnchor(back, "#fnref-" + key + "-1");
  }
  for (const row of copy.querySelectorAll(".code-row")) {
    if (row.nextElementSibling) row.append("\n");
  }
  for (const el of copy.querySelectorAll(".block-tools, .code-picker, .cm-widgetBuffer, .cm-gap, .cm-lineWrapping > br.cm-trailingBreak")) el.remove();
  for (const box of copy.querySelectorAll("input[type=checkbox]")) box.disabled = true;
  return copy.innerHTML;
}

export async function renderExportContent(docText, extensions, baseURL) {
  const holder = document.createElement("div");
  holder.style.cssText = "position:fixed;left:0;top:0;width:900px;height:5000px;z-index:-100;visibility:hidden";
  holder.setAttribute("aria-hidden", "true");
  document.body.append(holder);
  let view;
  try {
    view = new EditorView({parent:holder,state:EditorState.create({doc:docText,extensions})});
    const deadline = Date.now() + 5000;
    while (!forceParsing(view, view.state.doc.length, 500)) {
      if (Date.now() >= deadline) throw Error("Incomplete parse");
    }
    do {
      view.viewState.printing = true;
      view.measure();
      if (view.viewport.from === 0 && view.viewport.to >= view.state.doc.length) break;
      if (Date.now() >= deadline) throw Error("Incomplete document");
      await new Promise(resolve => setTimeout(resolve, 20));
    } while (true);
    const html = await prepareExport(view.contentDOM);
    const styles = collectPageStyles();
    if (typeof __KATEX_EXPORT_CSS__ === "string") {
      if (html.includes('class="katex')) styles.inlineStyles.push(__KATEX_EXPORT_CSS__);
      styles.cssHrefs = [];
    }
    return {
      html, styles,
      classes: { editor:view.dom.className, scroller:view.scrollDOM.className, content:view.contentDOM.className },
    };
  } finally {
    view?.destroy();
    holder.remove();
  }
}

/**
 * 导出当前文档：{ title, html }
 * @param extensions 阅读模式配置（由 main.js 传入，与主实例共用基础扩展）
 */
export async function buildExport({ docText, baseURL, extensions, theme }) {
  const { html: contentHTML, classes, styles } = await renderExportContent(docText, extensions, baseURL);
  const title = extractTitle(docText);
  return {
    title,
    html: buildExportHTML({
      title,
      theme,
      inlineStyles: styles.inlineStyles,
      cssHrefs: styles.cssHrefs,
      contentHTML,
      classes,
    }),
  };
}
