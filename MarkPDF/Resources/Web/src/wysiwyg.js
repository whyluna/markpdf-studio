// 所见即所得装饰层（FR-2.1）
// 原理：解析 lezer markdown 语法树，对「光标不在场」的语法标记施加隐藏/替换装饰，
// 对块级结构施加行样式；光标进入对应行/块时撤销装饰，显露源码（Typora 式手感）。
import { EditorView, Decoration, WidgetType } from "@codemirror/view";
import { RangeSetBuilder, StateEffect, StateField } from "@codemirror/state";
import { syntaxTree } from "@codemirror/language";
import katex from "katex";
import { docContext } from "./doccontext.js";
import { t } from "./strings.js";
import { customAnchorAt, scanExtended, scanMath, scanHighlights } from "./extended.js";
import { documentFeatures, DisclosureWidget } from "./research.js";
import { CodeWidget, widgetHeightCache, columnMetrics, button, copyText } from "./blocks.js";
import { EMOJI_MAP } from "./emoji-map.js";

/* ---------- 小部件 ---------- */

class TextWidget extends WidgetType {
  constructor(value, anchor = "", target = "", cls = "") { super(); Object.assign(this, {value, anchor, target, cls}); }
  eq(o) { return o.value === this.value && o.anchor === this.anchor && o.target === this.target && o.cls === this.cls; }
  toDOM() {
    const node = document.createElement(this.value === "\n" ? "br" : "span");
    if (this.anchor) node.dataset.anchor = this.anchor;
    if (this.value !== "\n") node.textContent = this.value;
    if (this.cls) node.className = this.cls;
    if (this.target) { node.dataset.linkUrl = "#" + this.target; node.classList.add("cm-link"); }
    return node;
  }
}

class CheckboxWidget extends WidgetType {
  constructor(checked, pos, readOnly) {
    super();
    this.readOnly = readOnly;
    this.checked = checked;
    this.pos = pos;
  }
  eq(o) {
    return o.checked === this.checked && o.pos === this.pos && this.readOnly === o.readOnly;
  }
  toDOM(view) {
    const box = document.createElement("input");
    box.type = "checkbox";
    box.className = "cm-task-checkbox";
    box.checked = this.checked;
    box.disabled = view.state.readOnly;
    box.toggleAttribute("checked", this.checked);
    box.addEventListener("mousedown", (e) => {
      e.preventDefault();
      if (view.state.readOnly) return;
      view.dispatch({
        changes: { from: this.pos, to: this.pos + 3, insert: this.checked ? "[ ]" : "[x]" },
      });
    });
    return box;
  }
  ignoreEvent() {
    return false;
  }
}

// 水平线
class HRWidget extends WidgetType {
  eq() {
    return true;
  }
  toDOM() {
    const el = document.createElement("span");
    el.className = "cm-hr";
    return el;
  }
}

// 无序列表标记（渲染美化第二阶段）：-/+/→ 按嵌套层级轮换 •/◦/▪（经典三级节奏，
// 与 Typora/GitHub 渲染一致）；替换的是源码 mark 本身，随后的空格保留原位
class ListBulletWidget extends WidgetType {
  constructor(depth) {
    super();
    this.depth = depth;
  }
  eq(o) {
    return o.depth === this.depth;
  }
  toDOM() {
    const el = document.createElement("span");
    el.className = "cm-list-bullet";
    el.textContent = ["•", "◦", "▪"][this.depth % 3];
    return el;
  }
}

// 有序列表标记：保留源码序号文本（1./1)）——所见即所得下序号即真实源码，
// 不重排；样式走 CSS（tabular-nums 对齐）
class ListNumWidget extends WidgetType {
  constructor(text) {
    super();
    this.text = text;
  }
  eq(o) {
    return o.text === this.text;
  }
  toDOM() {
    const el = document.createElement("span");
    el.className = "cm-list-num";
    el.textContent = this.text;
    return el;
  }
}

// emoji shortcode（:smile: → 😄，GitHub gemoji 全表）：码表查无此名（如时间 10:30:45
// 的 :30:）时不生成 widget，源码原样显示。双击落光标显露源码（与行内公式一致）
class EmojiWidget extends WidgetType {
  constructor(char, name) {
    super();
    this.char = char;
    this.name = name;
  }
  eq(o) {
    return o.char === this.char && o.name === this.name;
  }
  toDOM(view) {
    const el = document.createElement("span");
    el.className = "cm-emoji";
    el.textContent = this.char;
    el.title = `:${this.name}:`;
    el.addEventListener("dblclick", (e) => {
      e.preventDefault();
      const pos = view.posAtDOM(el);
      view.dispatch({ selection: { anchor: pos } });
      view.focus();
    });
    return el;
  }
  ignoreEvent() {
    return false;
  }
}

// KaTeX 公式（FR-2.4）：displayMode 为块级（div 独占成行），否则行内（span）
//
// 大尺寸 widget 高度估计与缓存（滚动抖动修复）：CM6 视口虚拟化对未测量的
// block widget 一律按单行高估计，滚入视口测出真实高度后文档总高阶梯式突增
//（滚动条 thumb 漂移、内容跳变）。对策：①按内容给 estimatedHeight；
// ②测量高度按内容 key 缓存（widget 随视口回收/重建后估计仍准确——
// 滚动来回经过同一公式不再「单行→真实」反复跳）；
// ③KaTeX 渲染结果缓存（重建帧不再成串同步 renderToString 掉帧）
const katexHtmlCache = new Map(); // displayMode+latex → HTML（FIFO 上限 500）

function cachePut(map, key, value, cap) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  if (map.size > cap) map.delete(map.keys().next().value);
}

// toDOM 后下一帧记录真实高度（jsdom 等无布局环境 offsetHeight=0，自然跳过）
function rememberHeight(key, el) {
  requestAnimationFrame(() => {
    if (el.isConnected && el.offsetHeight > 0) {
      cachePut(widgetHeightCache, key, el.offsetHeight, 300);
    }
  });
}

class MathWidget extends WidgetType {
  constructor(latex, displayMode, source) {
    super();
    this.latex = latex;
    this.displayMode = displayMode;
    this.source = source; // 原始源码，用于 eq 去重与异常降级
  }
  eq(o) {
    return o.source === this.source && o.displayMode === this.displayMode && o.latex === this.latex;
  }
  // CM6 高度图的唯一估计入口（block widget；行内返回 -1 随文本行高）
  get estimatedHeight() {
    if (!this.displayMode) return -1;
    const cached = widgetHeightCache.get("m:" + this.source);
    if (cached) return cached;
    // KaTeX display 单行约 44px 含上下 padding 16；多行环境（\\ 换行）按行累加
    const rows = (this.latex.match(/\\\\/g) || []).length + 1;
    return rows * 44 + 16;
  }
  toDOM(view) {
    const el = document.createElement(this.displayMode ? "div" : "span");
    el.className = this.displayMode ? "cm-math-display" : "cm-math-inline";
    if (this.anchor) el.dataset.anchor = this.anchor;
    const cacheKey = (this.displayMode ? "D:" : "I:") + this.latex;
    let html = katexHtmlCache.get(cacheKey);
    if (html === undefined) {
      try {
        html = katex.renderToString(this.latex, {
          displayMode: this.displayMode,
          throwOnError: false, // 语法错误时输出错误样式，不炸编辑器
          output: "html",
        });
      } catch {
        html = null; // 极端异常降级为源码文本
      }
      cachePut(katexHtmlCache, cacheKey, html, 500);
    }
    if (html != null) {
      el.innerHTML = html;
    } else {
      el.textContent = this.source;
    }
    if (this.displayMode) rememberHeight("m:" + this.source, el);
    // 块级单击、行内双击 → 光标落回公式源码处，显露源码进入编辑
    // （位置由 posAtDOM 实时解析，不怕上文编辑偏移；阅读模式 alwaysRender 下重渲染后仍是渲染态）
    el.addEventListener(this.displayMode ? "mousedown" : "dblclick", (e) => {
      e.preventDefault();
      const pos = view.posAtDOM(el);
      view.dispatch({ selection: { anchor: pos } });
      view.focus();
    });
    return el;
  }
  ignoreEvent() {
    return false;
  }
}

// 跳转到指定行并居中滚动（脚注引用/回跳共用）。
// 只滚动、不动光标：光标落进定义行会使该行变「活跃」显露源码、↩ 回跳标记被隐藏（回跳失灵的根因）
function jumpToLine(view, line) {
  if (line == null || line < 1 || line > view.state.doc.lines) return;
  const pos = view.state.doc.line(line).from;
  view.dispatch({ effects: EditorView.scrollIntoView(pos, { y: "center" }) });
}

// 脚注引用上标（FR-2.4）：[^label] → [n]（编号按首次引用顺序）。
// 单击跳到定义行；双击（mousedown detail≥2）落光标显露源码。
// 跳转必须挂 mousedown + preventDefault（CheckboxWidget 同款成熟模式）：click 时机太晚——
// WebKit 在 mousedown 默认行为里把光标放到 widget 旁的可编辑位置，行变活跃、widget 被
// 装饰重建销毁，click 到不了（真机点击无反应的根因；合成 click 不走原生落标路径测不出）
class FootnoteRefWidget extends WidgetType {
  constructor(n, label, defLine) {
    super();
    this.n = n;
    this.label = label;
    this.defLine = defLine;
  }
  eq(o) {
    return o.n === this.n && o.label === this.label && o.defLine === this.defLine;
  }
  toDOM(view) {
    const el = document.createElement("sup");
    el.className = "cm-footnote-ref";
    el.dataset.note = this.label;
    el.textContent = `[${this.n}]`;
    el.addEventListener("mousedown", (e) => {
      e.preventDefault();
      if (e.detail >= 2) {
        const pos = view.posAtDOM(el);
        view.dispatch({ selection: { anchor: pos } });
        view.focus();
      } else {
        jumpToLine(view, this.defLine);
      }
    });
    return el;
  }
}

// 脚注定义行回跳标记（GitHub ↩ 惯例）：定义↔引用按 label 唯一对应，
// 同一 label 可被多处引用，回跳到第一处引用。mousedown + preventDefault 同上
class FootnoteBackRefWidget extends WidgetType {
  constructor(refLine) {
    super();
    this.refLine = refLine;
  }
  eq(o) {
    return o.refLine === this.refLine;
  }
  toDOM(view) {
    const el = document.createElement("span");
    el.className = "cm-footnote-backref";
    el.textContent = "↩";
    el.addEventListener("mousedown", (e) => {
      e.preventDefault();
      jumpToLine(view, this.refLine);
    });
    return el;
  }
}

// 渲染态图片（FR-2.3）：光标不在行内时把 ![alt](src) 替换为真实图片；双击进入源码编辑。
// 尺寸语法（P2-1）：Obsidian `![alt|300](a.png)` / `![alt|300x200](…)` 与
// Typora `![alt](a.png =300x200)`（=300 宽、=x200 高）——解析层在 Image 节点处理，
// 此处只收解析结果。单击 → lightbox 放大查看（见 toDOM）
class ImageWidget extends WidgetType {
  constructor(src, alt, width, height) {
    super();
    this.src = src; // 已解析为 markpdf-file:// 绝对地址（尺寸后缀已剥离）
    this.alt = alt;
    this.width = width; // 数值 pt 或 undefined（保持原始尺寸）
    this.height = height;
  }
  eq(o) {
    return o.src === this.src && o.alt === this.alt && o.width === this.width && o.height === this.height;
  }
  toDOM(view) {
    let el;
    if (!this.src) {
      el = document.createElement("span");
      el.className = "cm-image-broken";
      el.textContent = `🖼 ${this.alt || t("imageFallbackAlt")}${t("imageDraftUnsupported")}`;
    } else {
      el = document.createElement("img");
      el.className = "cm-rendered-image";
      el.originalSource = this.src;
      el.src = this.src;
      el.alt = this.alt;
      if (this.width != null) el.style.width = `${this.width}px`;
      if (this.height != null) el.style.height = `${this.height}px`;
      // 加载完成后让 CM 重测行高：异步加载前按单行估计、加载后图片撑高行，
      // CM 的 ResizeObserver 不感知内容高度变化，不主动重测会留下高度差（滚动跳变）
      el.onload = () => view.requestMeasure();
      el.onerror = () => {
        // WKWebView 偶发丢弃 markpdf-file:// 的首次子资源请求（换档重渲染后必成功
        // 的实测结论）：自动重发一次，仍失败才降级提示
        if (!el.dataset.retried) {
          el.dataset.retried = "1";
          const src = el.src;
          el.src = "";
          setTimeout(() => {
            el.src = src;
          }, 250);
          return;
        }
        const span = document.createElement("span");
        span.className = "cm-image-broken";
        span.textContent = `🖼 ${t("imageLoadFailed")}${this.alt || this.src}`;
        el.replaceWith(span);
      };
      // 单击 → lightbox 放大（P2-1b）；alt 里有尺寸语法时 caption 显示剥离后的文本
      el.addEventListener("click", (e) => {
        e.preventDefault();
        openLightbox(this.src, this.alt);
      });
    }
    // 双击 → 光标落到图片语法处，显露源码进入编辑（位置由 posAtDOM 实时解析，不怕上文编辑偏移）
    el.addEventListener("dblclick", (e) => {
      e.preventDefault();
      const pos = view.posAtDOM(el);
      view.dispatch({ selection: { anchor: pos } });
      view.focus();
    });
    return el;
  }
  ignoreEvent() {
    return false;
  }
}

// 图片放大查看（P2-1b）：全屏遮罩 + 居中原尺寸，滚轮缩放（0.2–5×），
// 点遮罩/ESC 关闭。挂在 body 上（脱离编辑器 DOM，不受 CM 重建影响）；
// 导出的静态 HTML 只有 innerHTML 快照，监听器不随行——交互属 App 内体验
let lightboxEl = null;
let lightboxScale = 1;
function openLightbox(src, alt) {
  closeLightbox();
  const overlay = document.createElement("div");
  overlay.className = "cm-lightbox";
  const img = document.createElement("img");
  img.src = src;
  img.alt = alt ?? "";
  img.draggable = false;
  const caption = alt ? document.createElement("div") : null;
  if (caption) {
    caption.className = "cm-lightbox-caption";
    caption.textContent = alt;
  }
  lightboxScale = 1;
  overlay.append(img);
  if (caption) overlay.append(caption);
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay || e.target === caption) closeLightbox();
  });
  overlay.addEventListener("wheel", (e) => {
    e.preventDefault();
    // 缩放步进按事件来源分档：鼠标滚轮一格明显步进；触控板捏合（ctrl+wheel，
    // 高频小步事件）用更细步长，用户定档：滚轮 6%、捏合 5%
    const perEvent = e.ctrlKey ? 1.05 : 1.06;
    const step = e.deltaY < 0 ? perEvent : 1 / perEvent;
    lightboxScale = Math.min(5, Math.max(0.2, lightboxScale * step));
    img.style.transform = `scale(${lightboxScale})`;
  }, { passive: false });
  // 双击图片：复位到 1×
  img.addEventListener("dblclick", (e) => {
    e.stopPropagation();
    lightboxScale = 1;
    img.style.transform = "scale(1)";
  });
  const onKey = (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      closeLightbox();
    }
  };
  overlay.addEventListener("keydown", onKey);
  document.body.append(overlay);
  overlay.tabIndex = -1;
  overlay.focus();
  lightboxEl = overlay;
}
function closeLightbox() {
  if (lightboxEl) {
    lightboxEl.remove();
    lightboxEl = null;
  }
}

// 文内目录块（P2-2）：单独成行的 [TOC] / [[TOC]]（大小写不敏感）→ 目录 widget：
// 标题按层级缩进，点击滚动到对应标题。目录内容随文档变化重建（key 为标题签名）
class TocWidget extends WidgetType {
  constructor(headings, key) {
    super();
    this.headings = headings; // [{level, text, line}]
    this.key = key; // 标题签名（eq 判据：标题增删改都会重建目录）
  }
  eq(o) {
    return o.key === this.key;
  }
  get estimatedHeight() {
    return this.headings.length * 27 + 18;
  }
  toDOM(view) {
    const wrap = document.createElement("div");
    wrap.className = "cm-toc";
    for (const h of this.headings) {
      const item = document.createElement("div");
      item.className = "cm-toc-item";
      item.dataset.line = h.line;
      item.style.paddingLeft = `${Math.max(0, h.level - 1) * 15}px`;
      item.textContent = h.text;
      item.addEventListener("mousedown", (e) => {
        e.preventDefault();
        jumpToLine(view, h.line);
      });
      wrap.appendChild(item);
    }
    return wrap;
  }
  ignoreEvent() {
    return false;
  }
}

// 标题收集（与 main.js collectOutline 同口径：ATX/Setext → level/text/line）
function collectHeadingsForToc(state) {
  const items = [];
  syntaxTree(state).iterate({
    enter(node) {
      const m = /^(?:ATXHeading([1-6])|SetextHeading([12]))$/.exec(node.name);
      if (!m) return;
      const line = state.doc.lineAt(node.from);
      let text = line.text.replace(/^#{1,6}\s*/, "");
      if (m[1]) text = text.replace(/\s+#+\s*$/, "");
      text = text.trim();
      if (text) items.push({ level: m[1] ? Number(m[1]) : Number(m[2]), text, line: line.number });
      return false;
    },
  });
  return items;
}

// macOS hides overlay scrollbars at rest. Mark only the edges that hide cells.
// Recheck both the available width and the content width when fonts/layout change.
function trackTableEdges(wrap, scroller, table) {
  const update = () => {
    const left = scroller.scrollLeft;
    const remaining = scroller.scrollWidth - scroller.clientWidth - left;
    wrap.toggleAttribute("data-more-left", left > 1);
    wrap.toggleAttribute("data-more-right", remaining > 1);
  };
  scroller.addEventListener("scroll", update, { passive:true });
  const observer = new ResizeObserver(update);
  observer.observe(scroller);
  observer.observe(table);
  return () => {
    observer.disconnect();
    scroller.removeEventListener("scroll", update);
  };
}

// 表格可直接选字，双击定位到对应源码单元格。
class TableWidget extends WidgetType {
  constructor(model, source) {
    super();
    this.model = model; // { header: [segs], rows: [[segs]], rowOffsets: [int], showHeader: bool }
    this.source = source;
    this.sizeKey = "t:" + source;
    this.measured = widgetHeightCache.get(this.sizeKey);
  }
  eq(o) {
    return this.measured === o.measured && this.sameContent(o);
  }
  sameContent(o) {
    return o.source === this.source && o.model.signature === this.model.signature;
  }
  updateDOM(dom, view, previous) {
    return this.sameContent(previous);
  }
  get estimatedHeight() {
    const cached = this.measured ?? widgetHeightCache.get(this.sizeKey);
    if (cached) return cached;
    // 行高 = 单元格 padding 16 + 文本行 ~22；全空表头不生成 thead；上下 padding 16
    return (this.model.rows.length + (this.model.showHeader !== false ? 1 : 0)) * 38 + 16;
  }
  toDOM(view, measuring = false) {
    const wrap = document.createElement("div");
    wrap.className = "cm-table-widget";
    const scroller = document.createElement("div");
    scroller.className = "table-scroll";
    if (!measuring) rememberHeight(this.sizeKey, wrap);
    const table = document.createElement("table");

    const metrics = columnMetrics([this.model.header, ...this.model.rows]);
    const total = metrics.reduce((n, col) => n + col.weight, 0);
    const cols = document.createElement("colgroup");
    for (const item of metrics) {
      const col = document.createElement("col");
      col.style.width = (100 * item.weight / total).toFixed(2) + "%";
      cols.append(col);
    }
    table.append(cols);
    // Keep dense columns readable without moving the table outside the text measure.
    const readable = metrics.reduce((sum, col) => sum + Math.max(col.min, Math.min(col.weight * .64, 16)), 0);
    table.style.setProperty("--table-measure", readable.toFixed(2) + "em");
    scroller.tabIndex = 0;
    scroller.setAttribute("aria-label", t("table"));
    const appendSegs = (cellEl, segs, row, col) => {
      cellEl.dataset.offset = this.model.positions?.[row]?.[col] ?? this.model.rowOffsets[row];
      cellEl.style.setProperty("--min-cell", metrics[col].min.toFixed(2) + "em");
      if (this.model.align?.[col]) cellEl.style.textAlign = this.model.align[col];
      for (const seg of segs) {
        if (seg.lineBreak) {
          cellEl.appendChild(document.createElement("br"));
          continue;
        }
        // 单元格内行内公式（P1-3）：KaTeX 渲染（共享全局缓存）
        if (seg.note) {
          cellEl.append(new FootnoteRefWidget(seg.note.n, seg.note.label, seg.note.line).toDOM(view));
          continue;
        }
        if (seg.math) {
          const el = document.createElement("span");
          el.className = "cm-math-inline";
          try {
            const cacheKey = "I:" + seg.latex;
            let html = katexHtmlCache.get(cacheKey);
            if (html === undefined) {
              html = katex.renderToString(seg.latex, { displayMode: false, throwOnError: false, output: "html" });
              cachePut(katexHtmlCache, cacheKey, html, 500);
            }
            el.innerHTML = html;
          } catch {
            el.textContent = `$${seg.latex}$`; // 极端异常降级源码
          }
          cellEl.appendChild(el);
          continue;
        }
        const el = document.createElement("span");
        el.textContent = seg.text.replace(/\\\|/g, "|");
        if (seg.marks.includes("b")) el.style.fontWeight = "650";
        if (seg.marks.includes("i")) el.style.fontStyle = "italic";
        if (seg.marks.includes("s")) el.style.textDecoration = "line-through";
        if (seg.marks.includes("c")) el.classList.add("cm-inline-code");
        // classList.add 累加：单元格同时是 code+link 时两类都要保留（className 二次赋值会覆盖）
        if (seg.marks.includes("a")) {
          el.classList.add("cm-link");
          if (seg.url) el.dataset.linkUrl = seg.url;
        }
        if (seg.hl) el.classList.add("cm-highlight");
        cellEl.appendChild(el);
      }
    };

    // GFM 必须有表头源码行，但常见的“无标题键值表”会把所有表头单元格留空。
    // 与 VS Code 等工具一致：仍按列解析，只是不渲染一整行空白 thead。
    if (this.model.showHeader !== false) {
      const thead = document.createElement("thead");
      const htr = document.createElement("tr");
      htr.dataset.row = 0;
      for (const [index, segs] of this.model.header.entries()) {
        const th = document.createElement("th");
        appendSegs(th, segs, 0, index);
        htr.appendChild(th);
      }
      thead.appendChild(htr);
      table.appendChild(thead);
    }

    const tbody = document.createElement("tbody");
    this.model.rows.forEach((row, i) => {
      const tr = document.createElement("tr");
      tr.dataset.row = i + 1;
      for (const [index, segs] of row.entries()) {
        const td = document.createElement("td");
        appendSegs(td, segs, i + 1, index);
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    scroller.append(table);
    if (measuring) { wrap.append(scroller); return wrap; }
    const tools = document.createElement("div");
    tools.className = "table-tools block-tools";
    tools.append(
      button(t("copyMarkdown"), "MD", b => copyText(b, this.source)),
      button(t("copyTSV"), "TSV", b => copyText(b, [...table.rows].map(row =>
        [...row.cells].map(cell => cell.innerText.replace(/[\t\n]+/g, " ")).join("\t")).join("\n")))
    );
    wrap.append(scroller, tools);
    if (view.dom?.closest("#editor") && typeof ResizeObserver !== "undefined") {
      wrap.stopTableTracking = trackTableEdges(wrap, scroller, table);
    }
    wrap.addEventListener("dblclick", e => {
      if (view.state.readOnly) return;
      const cell = e.target.closest("th,td");
      if (!cell || e.metaKey) return;
      e.preventDefault();
      const pos = view.posAtDOM(wrap) + Number(cell.dataset.offset);
      view.dispatch({ selection: { anchor: pos }, effects: EditorView.scrollIntoView(pos, { y: "nearest" }) });
      view.focus();
    });
    return wrap;
  }
  destroy(dom) {
    dom.stopTableTracking?.();
  }
}

// Callout 高亮块（P1-2，GitHub Alerts / Obsidian 双语法）：按行着色（保留块内富文本渲染），
// [!type] 标记替换为「图标+标题」徽章。Obsidian 众多类型名折叠到 6 个规范色系（GitHub 五色 + 引用灰）
const CALLOUT_TYPES = (() => {
  const m = {};
  const put = (canon, keys) => keys.forEach((k) => (m[k] = canon));
  put("note", ["note", "info", "todo", "abstract", "summary", "tldr"]);
  put("tip", ["tip", "hint", "success", "check", "done", "example"]);
  put("important", ["important"]);
  put("warning", ["warning", "attention", "question", "help", "faq"]);
  put("caution", ["caution", "danger", "error", "bug", "failure", "fail", "missing"]);
  put("quote", ["quote", "cite"]);
  return m;
})();

// 规范类型的图标与默认标题（自定义标题跟在 ] 后时优先生效）
const CALLOUT_META = {
  note: { icon: "ℹ️", title: "备注" },
  tip: { icon: "💡", title: "提示" },
  important: { icon: "❗", title: "重要" },
  warning: { icon: "⚠️", title: "警告" },
  caution: { icon: "🛑", title: "危险" },
  quote: { icon: "💬", title: "引用" },
};

class CalloutBadgeWidget extends WidgetType {
  constructor(type, title) {
    super();
    this.type = type; // 规范类型名
    this.title = title; // 自定义标题；null = 用默认标题
  }
  eq(o) {
    return o.type === this.type && o.title === this.title;
  }
  toDOM() {
    const meta = CALLOUT_META[this.type];
    const el = document.createElement("span");
    el.className = "cm-callout-badge";
    el.textContent = `${meta.icon} ${this.title ?? meta.title}`;
    return el;
  }
}

// Mermaid 图表（P1-4 懒加载）：```mermaid 块整体替换为图表。渲染库 dist/mermaid-render.js
// （~2MB 独立产物）由首个 mermaid widget 注入 <script> 按需加载，不拖慢启动。
// 渲染失败（语法错误/库加载失败）降级显示源码；主题跟随明暗。
let mermaidScriptLoading = null;
function ensureMermaid() {
  if (window.__markpdfMermaid) return Promise.resolve();
  if (!mermaidScriptLoading) {
    mermaidScriptLoading = new Promise((resolve, reject) => {
      const s = document.createElement("script");
      // App 内走 markpdf-file:// 协议供给（file:// 页面动态加载本地脚本被 WebKit
      // 安全策略拦截）；浏览器调试用相对路径
      s.src = docContext.mermaidScriptURL || "dist/mermaid-render.js";
      s.onload = () => resolve();
      s.onerror = () => {
        mermaidScriptLoading = null; // 允许后续重试
        reject(new Error("mermaid script load failed"));
      };
      document.head.append(s);
    });
  }
  return mermaidScriptLoading;
}

let mermaidRenderSeq = 0;
class MermaidWidget extends WidgetType {
  constructor(definition, source) {
    super();
    this.definition = definition; // fence 内图表定义文本
    this.source = source; // 整块源码（eq 去重 + 降级显示）
  }
  eq(o) {
    return o.source === this.source;
  }
  get estimatedHeight() {
    const cached = widgetHeightCache.get("g:" + this.source);
    if (cached) return cached;
    const rows = this.definition.split("\n").length;
    return rows * 26 + 40; // 粗估：行数×行高 + 边距；实测后由缓存接管
  }
  toDOM(view) {
    const el = document.createElement("div");
    el.className = "cm-mermaid";
    el.textContent = "⏳ 图表渲染中…";
    rememberHeight("g:" + this.source, el);
    el.renderComplete = ensureMermaid()
      .then(async () => {
        const mermaid = window.__markpdfMermaid;
        if (!el.isConnected) return;
        try {
          mermaid.initialize({
            theme: document.documentElement.dataset.theme === "dark" ? "dark" : "default",
          });
          const { svg } = await mermaid.render(`markpdf-mmd-${++mermaidRenderSeq}`, this.definition);
          if (!el.isConnected) return;
          el.innerHTML = svg;
          el.classList.add("cm-mermaid-done");
          view.requestMeasure(); // SVG 真实高度替代估计
        } catch (err) {
          // 语法错误：GitHub 同款处置——友好文案 + 错误详情（pre-wrap 换行显示，
          // 便于用户报障时直接带出真实原因）
          if (!el.isConnected) return;
          el.classList.add("cm-mermaid-error");
          el.textContent = `⚠️ 图表语法错误（点击进入源码编辑）\n${(err && err.message) || err}`;
        }
      })
      .catch(() => {
        if (!el.isConnected) return;
        el.classList.add("cm-mermaid-error");
        el.classList.add("cm-mermaid-error");
        el.textContent = this.source;
      });
    // 单击落光标回源码编辑（块级公式同款）
    el.addEventListener("mousedown", (e) => {
      e.preventDefault();
      const pos = view.posAtDOM(el);
      view.dispatch({ selection: { anchor: pos } });
      view.focus();
    });
    return el;
  }
  ignoreEvent() {
    return false;
  }
}

/* ---------- 工具 ---------- */

// 选区是否触及 [from, to]
function rangeActive(state, from, to) {
  for (const r of state.selection.ranges) {
    if (r.from <= to && r.to >= from) return true;
  }
  return false;
}

// 选区是否触及 pos 所在的整行
function lineActive(state, pos) {
  const line = state.doc.lineAt(pos);
  return rangeActive(state, line.from, line.to);
}

const headingClass = {
  ATXHeading1: "cm-h1",
  ATXHeading2: "cm-h2",
  ATXHeading3: "cm-h3",
  ATXHeading4: "cm-h4",
  ATXHeading5: "cm-h5",
  ATXHeading6: "cm-h6",
  SetextHeading1: "cm-h1",
  SetextHeading2: "cm-h2",
};

/* ---------- 表格模型解析 ---------- */

// 行内链接的 (...) 整段都是元数据，包含 URL、可选标题与其间的空白。
function linkDestination(node, doc) {
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.name === "LinkMark" && doc.sliceString(child.from, child.to) === "(") {
      return { from: child.from, to: node.to };
    }
  }
  return null;
}

// 单元格内联内容 → 带样式片段（marks: b/i/s/c/a；hl=高亮底；math=行内公式）。
// 公式/高亮由单元格级正则扫描补充（lezer 不解析单元格内 $..$ / ==..==，
// 全文档扫描又把表格整体排除——此前单元格内公式只能显示源码，P1-3 补齐）
function refKey(raw) {
  return raw.replace(/^!?\[|\]$/g, "").trim().replace(/\s+/g, " ").toLowerCase();
}

function urlOf(node, doc, refs) {
  const explicit = node.getChild("URL");
  if (explicit) return doc.sliceString(explicit.from, explicit.to).replace(/^<|>$/g, "");
  const label = node.getChild("LinkLabel");
  const key = label && refKey(doc.sliceString(label.from, label.to));
  return refs.get(key || refKey(doc.sliceString(node.from, label?.from ?? node.to)));
}

function autoURL(text) {
  if (/^www\./i.test(text)) return "https://" + text;
  if (!text.includes(":") && text.includes("@")) return "mailto:" + text;
  return text;
}

function decodeEntity(text) {
  if (!/^&(?:[a-z][\w]+|#\d+|#x[\da-f]+);$/i.test(text) || typeof document === "undefined") return text;
  const node = document.createElement("textarea");
  node.innerHTML = text;
  return node.value;
}

function cellSegments(state, cell, ext) {
  const segs = [];
  const excludeRanges = [];
  const emit = (f, t, marks, linkURL = null) => {
    if (f >= t) return;
    const seg = { from: f, to: t, text: state.doc.sliceString(f, t), marks };
    if (linkURL) seg.url = linkURL;
    segs.push(seg);
  };
  const SKIP = new Set(["EmphasisMark", "CodeMark", "StrikethroughMark", "LinkMark", "LinkLabel"]);
  const walk = (node, marks, linkURL = null) => {
    if (SKIP.has(node.name)) return;
    if (node.name === "URL") {
      const url = state.doc.sliceString(node.from, node.to);
      emit(node.from, node.to, marks + "a", autoURL(url));
      return;
    }
    if (node.name === "Entity" || node.name === "Escape") {
      const raw = state.doc.sliceString(node.from, node.to);
      segs.push({from: node.from, to: node.to, marks, text: node.name === "Entity" ? decodeEntity(raw) : raw.slice(1)});
      return;
    }
    if (node.name === "InlineCode") excludeRanges.push({from: node.from-cell.from, to: node.to-cell.from});
    if (node.name === "HTMLTag" && /^<br[ \t]*\/?>$/i.test(state.doc.sliceString(node.from, node.to))) {
      segs.push({ from: node.from, to: node.to, lineBreak: true });
      return;
    }
    let m = marks;
    let end = node.to;
    if (node.name === "StrongEmphasis") m += "b";
    else if (node.name === "Emphasis") m += "i";
    else if (node.name === "Strikethrough") m += "s";
    else if (node.name === "InlineCode") m += "c";
    else if (node.name === "Link") {
      const note = ext.notes.get(node.from);
      if (note) {
        segs.push({from: node.from, to: node.to, note, marks});
        return;
      }
      linkURL = urlOf(node, state.doc, ext.refs);
      if (!linkURL) { emit(node.from, node.to, marks); return; }
      m += "a";
      const destination = linkDestination(node, state.doc);
      if (destination) {
        end = destination.from;
        excludeRanges.push({ from: end - cell.from, to: destination.to - cell.from });
      }
      // 表格整体替换后，内部 DOM 无法各自 posAtDOM 回源码；直接携带该 Link 的 URL
      for (let c = node.firstChild; c; c = c.nextSibling) {
        if (c.name === "URL") linkURL = state.doc.sliceString(c.from, c.to);
      }
    }
    let pos = node.from;
    for (let c = node.firstChild; c && c.from < end; c = c.nextSibling) {
      emit(pos, c.from, m, linkURL); // 命名节点之间的间隙是纯文本
      walk(c, m, linkURL);
      pos = c.to;
    }
    emit(pos, end, m, linkURL);
  };
  let pos = cell.from;
  for (let c = cell.firstChild; c; c = c.nextSibling) {
    emit(pos, c.from, "");
    walk(c, "");
    pos = c.to;
  }
  emit(pos, cell.to, "");
  return splitCellRanges(segs, state.doc.sliceString(cell.from, cell.to), cell.from, excludeRanges);
}

// 把单元格内行内公式/高亮范围切进片段流：
// plain 片段按范围裁剪（保留原有 b/i/s/c/a 标记；高亮段叠加 hl），
// 公式段整体替换为 KaTeX（内部 marks 忽略——内容是 LaTeX 源），
// 高亮的 == 定界符按 skip 段丢弃。高亮与公式相交时先到先得
//（扫描器本身已把公式范围内的 == 排除，此处为兜底）
function splitCellRanges(segs, text, base, excludeRanges) {
  const maths = scanMath(text, excludeRanges)
    .filter((m) => !m.displayMode) // 单元格内只取行内公式（块级 $$ 不适合塞进表格）
    .map((m) => ({ from: base + m.from, to: base + m.to, latex: m.latex, kind: "math" }));
  const hls = [];
  for (const h of scanHighlights(
    text,
    [...excludeRanges, ...maths.map((m) => ({ from: m.from - base, to: m.to - base }))]
  )) {
    hls.push({ from: base + h.openFrom, to: base + h.openTo, kind: "skip" });
    hls.push({ from: base + h.contentFrom, to: base + h.contentTo, kind: "hl" });
    hls.push({ from: base + h.closeFrom, to: base + h.closeTo, kind: "skip" });
  }
  if (!maths.length && !hls.length) return segs;
  const marks = [...maths, ...hls].sort((a, b) => a.from - b.from);
  const clip = (from, to, hl) => {
    for (const s of segs) {
      const f = Math.max(s.from, from);
      const t = Math.min(s.to, to);
      if (f >= t) continue;
      if (s.lineBreak || s.note) {
        result.push(s);
        continue;
      }
      const out = { text: s.text.slice(f - s.from, t - s.from), marks: s.marks };
      if (s.url) out.url = s.url;
      if (hl) out.hl = true;
      result.push(out);
    }
  };
  const result = [];
  let cursor = base;
  for (const r of marks) {
    if (r.from < cursor) continue;
    clip(cursor, r.from, false);
    if (r.kind === "math") result.push({ math: true, latex: r.latex, marks: "" });
    else if (r.kind === "hl") clip(r.from, r.to, true);
    cursor = r.to; // skip：直接越过（不产出片段）
  }
  clip(cursor, base + text.length, false);
  return result;
}

// 图片 src 解析（FR-2.3）：相对路径按文档目录解析为 markpdf-file:// 绝对地址
// （WKWebView 沙盒无法直接读工作区文件，走自定义协议由 native 供给）；
// http(s)/data:/blob: 原样返回；无基准目录（草稿）返回 null 触发降级提示
function resolveImageURL(src) {
  if (/^(https?:|data:|blob:)/i.test(src)) return src;
  if (!docContext.baseURL) return null;
  try {
    const abs = new URL(src, docContext.baseURL);
    return "markpdf-file://" + abs.host + abs.pathname;
  } catch {
    return null;
  }
}

// 从 TableHeader / TableRow 恢复完整列位。Lezer 会省略空单元格的 TableCell 节点，
// 不能直接 compactMap 节点，否则全空表头会被误判失败、部分空表头/空正文格会左移错列。
function tableRowCells(state, rowNode, ext, positions, base) {
  const delimiters = [];
  const parsedCells = [];
  for (let child = rowNode.firstChild; child; child = child.nextSibling) {
    if (child.name === "TableDelimiter") delimiters.push(child);
    else if (child.name === "TableCell") parsedCells.push(child);
  }
  if (delimiters.length === 0) {
    positions.push(...parsedCells.map(c => c.from - base));
    return parsedCells.map((cell) => cellSegments(state, cell, ext));
  }

  // 行首/行尾 pipe 只是边框，不增加列；中间 pipe 才是列分隔符。
  const beforeFirst = state.doc.sliceString(rowNode.from, delimiters[0].from);
  const afterLast = state.doc.sliceString(delimiters[delimiters.length - 1].to, rowNode.to);
  const hasLeadingPipe = beforeFirst.trim() === "";
  const hasTrailingPipe = afterLast.trim() === "";
  const internal = delimiters.slice(hasLeadingPipe ? 1 : 0, hasTrailingPipe ? -1 : undefined);

  const starts = [hasLeadingPipe ? delimiters[0].to : rowNode.from];
  const ends = [];
  for (const delimiter of internal) {
    ends.push(delimiter.from);
    starts.push(delimiter.to);
  }
  ends.push(hasTrailingPipe ? delimiters[delimiters.length - 1].from : rowNode.to);

  return starts.map((from, index) => {
    const to = ends[index];
    const cell = parsedCells.find((candidate) => candidate.from >= from && candidate.to <= to);
    positions.push((cell?.from ?? from) - base);
    return cell ? cellSegments(state, cell, ext) : [];
  });
}

// 遍历 Table 节点，提取表头/数据行单元格与各行相对表格起点的偏移；解析失败返回 null（降级源码样式）
function buildTableModel(state, tableNode, ext) {
  const positions = [];
  const delimiter = tableNode.getChild("TableDelimiter");
  const align = delimiter ? state.doc.sliceString(delimiter.from, delimiter.to).trim().replace(/^\||\|$/g, "")
    .split("|").map(s => s.trim()).map(s => s.endsWith(":") ? (s.startsWith(":") ? "center" : "right") : "left") : [];
  let header = null;
  const rows = [];
  const rowOffsets = [];
  let widgetFrom = -1;
  for (let child = tableNode.firstChild; child; child = child.nextSibling) {
    if (child.name !== "TableHeader" && child.name !== "TableRow") continue;
    const lineFrom = state.doc.lineAt(child.from).from;
    if (widgetFrom < 0) widgetFrom = lineFrom;
    const offsets = [];
    const cells = tableRowCells(state, child, ext, offsets, widgetFrom);
    positions.push(offsets);
    rowOffsets.push(lineFrom - widgetFrom);
    if (child.name === "TableHeader") header = cells;
    else rows.push(cells);
  }
  if (!header || header.length === 0) return null;
  // GFM：正文缺列补空格，多出的列忽略；保证 DOM 每行列数稳定。
  const normalizedRows = rows.map((row) =>
    Array.from({ length: header.length }, (_, index) => row[index] ?? [])
  );
  const showHeader = header.some((cell) => cell.length > 0);
  return { header, rows: normalizedRows, rowOffsets, showHeader, positions, align, signature: ext.signature };
}

/* ---------- 装饰构建 ---------- */

// (doc, 语法树) 级重活：排除范围收集（全树遍历）+ scanExtended（全文字符串化 + 三轮正则扫描）。
// 结果只依赖 (state.doc, syntaxTree)、与选区无关，故可按引用记忆化（见 wysiwyg() 内 scanOf）：
// 纯选区交易（方向键/点击）复用缓存，文档变化（doc 引用必变）或后台解析推进（tree 引用变化）时失效重建
function computeScan(state) {
  // 收集排除范围。代码区内三种语法不生效；
  // 图片/表格会被整体 replace，其内部再叠加 replace 会互相重叠，一并排除
  const excludeRanges = [];
  // 带 URL 子节点的 Link（如 `[^a](x)`：lezer 整体解析为 Link）：仅脚注扫描排除——
  // 该写法按链接渲染，前缀 `[^a]` 不得再生成脚注 widget（与 Link 隐藏装饰 replace 相交，
  // CM 明令禁止、行为未定义）；纯脚注引用 `[^a]`（无 URL 子节点）不在此列，照常渲染上标
  const refs = new Map();
  const footnoteExcludes = [];
  const tables = [];
  const code = [];
  syntaxTree(state).iterate({
    enter(node) {
      if (node.name === "LinkReference") {
        const label = node.node.getChild("LinkLabel");
        const url = node.node.getChild("URL");
        if (label && url) {
          const key = refKey(state.doc.sliceString(label.from, label.to));
          if (!key.startsWith("^") && !refs.has(key)) refs.set(key, state.doc.sliceString(url.from, url.to).replace(/^<|>$/g, ""));
        }
      }
      if (node.name === "Table") tables.push({from:node.from,to:node.to});
      if (["CodeBlock", "FencedCode", "InlineCode"].includes(node.name)) code.push({from:node.from,to:node.to});
      if (
        node.name === "InlineCode" ||
        node.name === "FencedCode" ||
        node.name === "CodeBlock" ||
        node.name === "IndentedCode" ||
        node.name === "Image" ||
        node.name === "Table"
      ) {
        excludeRanges.push({ from: node.from, to: node.to });
        return;
      }
      if (node.name === "Link") {
        const destination = linkDestination(node.node, state.doc);
        if (destination) excludeRanges.push(destination);
        for (let c = node.node.firstChild; c; c = c.nextSibling) {
          if (c.name === "URL") {
            footnoteExcludes.push({ from: node.from, to: node.to });
            break;
          }
        }
      }
      if (node.name === "HTMLTag") {
        const anchor = customAnchorAt(node.node, state.doc);
        if (anchor) excludeRanges.push(anchor);
      }
    },
  });
  const text = state.doc.toString();
  const features = documentFeatures(text, excludeRanges);
  excludeRanges.push(...features.disclosures, ...features.keys);
  const ext = scanExtended(text, excludeRanges, footnoteExcludes);
  ext.features = documentFeatures(text, excludeRanges.filter(x => !features.disclosures.includes(x) && !features.keys.includes(x)), ext.maths);
  ext.refs = refs;
  ext.exclusions = excludeRanges;
  ext.code = code;
  ext.notes = new Map();
  const refsInTables = [];
  for (const table of tables) {
    for (const m of text.slice(table.from, table.to).matchAll(/(?<![\\!])\[\^([^\]\s]+)\](?!\()/g)) {
      const from = table.from + m.index;
      if (!code.some(r => r.from <= from && from < r.to)) refsInTables.push({ label: m[1], from, table: true });
    }
  }
  const numbers = new Map();
  ext.allRefs = [...ext.footnoteRefs, ...refsInTables].sort((a,b) => a.from-b.from);
  for (const r of ext.allRefs) {
    if (!numbers.has(r.label)) numbers.set(r.label, numbers.size + 1);
    r.n = numbers.get(r.label);
    if (r.table) {
      const def = ext.footnoteDefs.find(d => d.label === r.label);
      ext.notes.set(r.from, { ...r, line: def ? state.doc.lineAt(def.from).number : null });
    }
  }
  ext.signature = JSON.stringify([[...refs], [...ext.notes]]);
  return { doc: state.doc, tree: syntaxTree(state), ext };
}

function buildDecorations(state, alwaysRender, ext) {
  const decos = [];
  const addMark = (from, to, cls) => {
    if (from < to) decos.push({ from, to, deco: Decoration.mark({ class: cls }) });
  };
  const addHide = (from, to) => {
    if (from <= to) decos.push({ from, to, deco: Decoration.replace({}) });
  };
  const addLine = (from, cls) => {
    decos.push({ from, to: from, deco: Decoration.line({ class: cls }) });
  };
  const addWidgetReplace = (from, to, widget) => {
    decos.push({ from, to, deco: Decoration.replace({ widget }) });
  };
  const addWidget = (from, widget) => {
    decos.push({ from, to: from, deco: Decoration.widget({ widget, side: 1 }) });
  };

  // active 判定：阅读模式（alwaysRender）下永不显露源码
  const isLineActive = (pos) => !alwaysRender && lineActive(state, pos);
  const isRangeActive = (from, to) => !alwaysRender && rangeActive(state, from, to);

  /* ---- 扩展语法（FR-2.4）：数学公式 / 高亮 / 脚注（扫描结果由调用方按 (doc, 语法树) 记忆化供给） ---- */

  // 扩展语法当前生效的 replace 范围：树装饰落在其中必须抑制（避免 replace 重叠，
  // 如公式块内的强调标记、被识别为 Link 的脚注引用 [^a]）
  const extReplaces = [];
  const {disclosures, keys, citations} = ext.features;
  for (const block of disclosures) {
    extReplaces.push(block);
    if (!isRangeActive(block.from, block.to)) decos.push({
      from:block.from, to:block.to, deco:Decoration.replace({widget:new DisclosureWidget(block), block:true}),
    });
  }
  for (const item of [...keys, ...citations]) {
    extReplaces.push(item);
    if (!isLineActive(item.from)) {
      addWidgetReplace(item.from, item.to, new TextWidget(item.caption, item.anchor, item.target,
        item.key || item.target ? "cm-reference" : "cm-key"));
    }
  }

  for (const m of ext.maths) {
    if (isRangeActive(m.from, m.to)) continue; // 光标在场 → 显露源码
    const source = state.doc.sliceString(m.from, m.to);
    const widget = new MathWidget(m.latex, m.displayMode, source);
    widget.anchor = m.anchor;
    if (m.displayMode) {
      // 块级公式：所在行首尾仅剩空白时按行边界整块替换；嵌在行内则退为行内 widget
      const startLine = state.doc.lineAt(m.from);
      const endLine = state.doc.lineAt(m.to);
      const alone =
        /^\s*$/.test(startLine.text.slice(0, m.from - startLine.from)) &&
        /^\s*$/.test(endLine.text.slice(m.to - endLine.from));
      if (alone) {
        decos.push({
          from: startLine.from,
          to: endLine.to,
          deco: Decoration.replace({ widget, block: true }),
        });
        extReplaces.push({ from: startLine.from, to: endLine.to });
        continue;
      }
    }
    addWidgetReplace(m.from, m.to, widget);
    extReplaces.push({ from: m.from, to: m.to });
  }

  for (const h of ext.highlights) {
    // 高亮内容始终带底色（对齐 Emphasis 的显隐策略），光标不在场时隐藏两侧 ==
    addMark(h.contentFrom, h.contentTo, "cm-highlight");
    if (!isRangeActive(h.from, h.to)) {
      addHide(h.openFrom, h.openTo);
      addHide(h.closeFrom, h.closeTo);
    }
  }

  for (const r of ext.footnoteRefs) {
    if (isRangeActive(r.from, r.to)) continue;
    // 定义行号（可能缺失——悬空引用不跳转）
    const def = ext.footnoteDefs.find((d) => d.label === r.label);
    const defLine = def ? state.doc.lineAt(def.markerFrom).number : null;
    addWidgetReplace(r.from, r.to, new FootnoteRefWidget(r.n, r.label, defLine));
    extReplaces.push({ from: r.from, to: r.to });
  }

  for (const d of ext.footnoteDefs) {
    decos.push({from: d.from, to: d.from, deco: Decoration.line({
      class: "cm-footnote-def", attributes: {"data-definition": d.label, "data-number": "[" + (ext.allRefs.find(r => r.label === d.label)?.n ?? d.label) + "] "},
    })});
    if (!isLineActive(d.markerFrom)) {
      addHide(d.markerFrom, d.markerTo);
      // 定义行可能被语法树解析为 Paragraph+Link（前缀 [^label] 的 [ ] 会被 Link 分支隐藏），
      // 标记隐藏范围同样需抑制树装饰
      extReplaces.push({ from: d.markerFrom, to: d.markerTo });
      // 行尾回跳标记 ↩：跳回第一处引用（多对一取首个）
      const firstRef = ext.allRefs.find((r) => r.label === d.label);
      if (firstRef) {
        addWidget(state.doc.lineAt(d.markerFrom).to, new FootnoteBackRefWidget(state.doc.lineAt(firstRef.from).number));
      }
    }
  }

  // 代码块范围（下方空行压缩判定用；iterate 内收集）
  const codeRanges = [];

  // [TOC] / [[TOC]] 目录块（P2-2）：需在树遍历前处理——`[TOC]` 被 lezer 解析为
  // Link（两 LinkMark），整行 block replace 与其隐藏装饰相交是 CM 禁止项，
  // 先登记 extReplaces 抑制。文档无标题时保持源码不渲染
  const tocHeadings = collectHeadingsForToc(state);
  if (tocHeadings.length > 0) {
    const tocKey = tocHeadings.map((h) => `${h.level}:${h.text}@${h.line}`).join("|");
    const tocRe = /^\s*\[?\[TOC\]\]?\s*$/i;
    for (let n = 1; n <= state.doc.lines; n++) {
      const line = state.doc.line(n);
      if (!tocRe.test(line.text) || isLineActive(line.from) ||
          ext.exclusions.some(r => r.from <= line.from && line.from < r.to)) continue;
      decos.push({
        from: line.from,
        to: line.to,
        deco: Decoration.replace({ widget: new TocWidget(tocHeadings, tocKey), block: true }),
      });
      extReplaces.push({ from: line.from, to: line.to });
    }
  }

  syntaxTree(state).iterate({
    enter(node) {
      const { name, from, to } = node;

      // 代码块范围收集（段落空行压缩需跳过：代码区内的空行是内容，行高不可变）
      if (name === "FencedCode" || name === "CodeBlock" || name === "IndentedCode") {
        codeRanges.push({ from, to });
      }

      // 落在扩展语法 replace 范围内的节点不再装饰（避免 replace 重叠）
      for (const r of extReplaces) {
        if (from >= r.from && to <= r.to) return false;
      }

      // 标题行样式
      if (headingClass[name]) {
        const line = state.doc.lineAt(from);
        decos.push({from: line.from, to: line.from, deco: Decoration.line({
          class: headingClass[name], attributes: {"data-heading-line": String(line.number)},
        })});
        return;
      }

      switch (name) {
        case "HeaderMark": {
          // ATX 的 # 序列：光标不在本行时连同尾随空格一起隐藏
          if (!isLineActive(from)) {
            const end = state.doc.sliceString(to, to + 1) === " " ? to + 1 : to;
            addHide(from, end);
          }
          return false;
        }

        case "EmphasisMark":
        case "CodeMark":
        case "StrikethroughMark": {
          if (!isLineActive(from)) addHide(from, to);
          return false;
        }

        case "ListMark": {
          // 列表标记渲染（美化第二阶段）：任务项的 - 连同尾随空格整体隐藏
          //（复选框自带间距，Typora 同款无前置符号）；普通项替换为 bullet/序号样式 widget。
          // 光标在本行显露源码
          if (isLineActive(from)) return false;
          const rest = state.doc.sliceString(to, state.doc.lineAt(to).to);
          if (/^\s*\[[ xX]\]/.test(rest)) {
            const end = rest[0] === " " ? to + 1 : to;
            addHide(from, end);
            return false;
          }
          const listNode = node.node.parent?.parent; // ListMark → ListItem → BulletList/OrderedList
          if (listNode?.name === "OrderedList") {
            addWidgetReplace(from, to, new ListNumWidget(state.doc.sliceString(from, to)));
          } else {
            let depth = 0;
            for (let p = node.node.parent; p; p = p.parent) {
              if (p.name === "ListItem") depth++;
            }
            addWidgetReplace(from, to, new ListBulletWidget(depth - 1));
          }
          return false;
        }

        case "Subscript":
        case "Superscript": {
          // 上下标（GFM 扩展，lezer 默认解析）：内容整体上/下标样式，定界符 ~ ^ 隐藏
          addMark(from, to, name === "Subscript" ? "cm-sub" : "cm-sup");
          if (!isLineActive(from)) {
            for (let c = node.node.firstChild; c; c = c.nextSibling) {
              if (c.name === name + "Mark") addHide(c.from, c.to);
            }
          }
          return false;
        }

        case "Emoji": {
          // emoji shortcode（:smile: → 😄，GitHub gemoji 全表）；码表查无（如时间串 :30:）
          // 不生成 widget，源码原样。光标在场显露源码
          if (!isLineActive(from)) {
            const short = state.doc.sliceString(from + 1, to - 1);
            const char = EMOJI_MAP.get(short);
            if (char) addWidgetReplace(from, to, new EmojiWidget(char, short));
          }
          return false;
        }

        case "Emphasis":
          addMark(from, to, "cm-em");
          return;
        case "StrongEmphasis":
          addMark(from, to, "cm-strong");
          return;
        case "Strikethrough":
          addMark(from, to, "cm-strike");
          return;
        case "InlineCode":
          addMark(from, to, "cm-inline-code");
          return;

        case "LinkReference": {
          if (["[^", "[@"].includes(state.doc.sliceString(from, from + 2))) return false;
          if (!isRangeActive(from, to)) {
            addHide(from, to);
            addLine(state.doc.lineAt(from).from, "cm-hidden-def");
          }
          return false;
        }
        case "Link":
        case "URL":
        case "Autolink": {
          const raw = state.doc.sliceString(from, to);
          const url = name === "Link" ? urlOf(node.node, state.doc, ext.refs)
            : autoURL(name === "URL" ? raw : raw.slice(1, -1));
          if (!url) return false;
          decos.push({ from, to, deco: Decoration.mark({ class: "cm-link", attributes: { "data-link-url": url } }) });
          if (!isRangeActive(state.doc.lineAt(from).from, state.doc.lineAt(to).to)) {
            const dest = linkDestination(node.node, state.doc) ?? node.node.getChild("LinkLabel");
            if (dest) addHide(dest.from, dest.to);
            for (let c = node.node.firstChild; c && c.from < (dest?.from ?? to); c = c.nextSibling) {
              if (c.name === "LinkMark") addHide(c.from, c.to);
              if (c.name === "StrongEmphasis" || c.name === "Emphasis" || c.name === "InlineCode") {
                addMark(c.from, c.to, c.name === "InlineCode" ? "cm-inline-code" : c.name === "Emphasis" ? "cm-em" : "cm-strong");
                for (let tag = c.firstChild; tag; tag = tag.nextSibling) {
                  if (tag.name.endsWith("Mark")) addHide(tag.from, tag.to);
                }
              }
            }
          }
          return false;
        }
        case "Entity":
        case "Escape":
          if (!isLineActive(from)) {
            const raw = state.doc.sliceString(from, to);
            addWidgetReplace(from, to, new TextWidget(name === "Escape" ? raw.slice(1) : decodeEntity(raw)));
          }
          return false;
        case "HTMLTag": {
          const anchor = customAnchorAt(node.node, state.doc);
          if (isLineActive(from)) return false;
          if (anchor) addWidgetReplace(from, anchor.to, new TextWidget("", anchor.id));
          else if (/^<br\s*\/?>$/i.test(state.doc.sliceString(from, to))) {
            addWidgetReplace(from, to, new TextWidget("\n"));
          }
          return false;
        }

        case "Image": {
          // 光标不在行内 → 替换为真实图片（FR-2.3）；在场或无 src → 退化隐藏标记
          if (!isLineActive(from)) {
            let src = urlOf(node.node, state.doc, ext.refs) ?? "";
            for (let c = node.node.firstChild; c; c = c.nextSibling) {
              if (c.name === "URL") src = state.doc.sliceString(c.from, c.to);
            }
            if (src) {
              const raw = state.doc.sliceString(from, to);
              let alt = (/^!\[([^\]]*)\]/.exec(raw) || [])[1] ?? "";
              // 尺寸语法（P2-1）：先剥 Typora 的 URL 尾缀 ` =WxH`，再剥 Obsidian 的 alt 尾缀 `|W[xH]`
              let width;
              let height;
              const tm = /\s+=\s*(\d+)?x?(\d+)?\s*$/.exec(src);
              if (tm) {
                src = src.slice(0, tm.index);
                if (tm[1]) width = Number(tm[1]);
                if (tm[2]) height = Number(tm[2]);
              }
              const om = /\|(\d+)(?:x(\d+))?\s*$/.exec(alt);
              if (om) {
                alt = alt.slice(0, om.index).trimEnd();
                width = Number(om[1]);
                if (om[2]) height = Number(om[2]);
              }
              addWidgetReplace(from, to, new ImageWidget(resolveImageURL(src), alt, width, height));
              return false;
            }
          }
          addMark(from, to, "cm-image");
          for (let c = node.node.firstChild; c; c = c.nextSibling) {
            if ((c.name === "LinkMark" || c.name === "URL") && !isLineActive(c.from)) {
              addHide(c.from, c.to);
            }
          }
          return false;
        }

        case "Blockquote": {
          // 注意节点名大小写：lezer 是 "Blockquote"（小写 q）——曾写成 BlockQuote
          // 导致引用块行样式从未生效的存量 bug，随 P1-2 一并修复
          const firstLine = state.doc.lineAt(from);
          const lastLineNum = state.doc.lineAt(to).number;
          // Callout 高亮块（P1-2）：首行 > [!type]（大小写不敏感；GitHub Alerts / Obsidian 通用）
          const cm = /^>\s*\[!(\w+)\]\s*(.*)$/.exec(firstLine.text);
          const canon = cm ? CALLOUT_TYPES[cm[1].toLowerCase()] : null;
          if (canon) {
            for (let n = firstLine.number; n <= lastLineNum; n++) {
              let cls = `cm-callout cm-callout-${canon}`;
              if (n === firstLine.number) cls += " cm-callout-first";
              if (n === lastLineNum) cls += " cm-callout-last";
              addLine(state.doc.line(n).from, cls);
            }
            // [!type] 标记 → 徽章 widget（自定义标题保留在其后的源文本里）；光标在场显源码。
            // 徽章范围先登记 extReplaces：[!type] 会被 lezer 误解析为 Link（两个 LinkMark），
            // 其隐藏装饰与本 replace 相交是 CM 禁止项。return 继续（非 false）：QuoteMark 等仍生效
            if (!isLineActive(firstLine.from)) {
              const markFrom = firstLine.from + firstLine.text.indexOf("[!");
              const markTo = markFrom + cm[1].length + 3; // [!xxx] 共 len+3 字符
              const customTitle = cm[2].trim();
              extReplaces.push({ from: markFrom, to: markTo });
              addWidgetReplace(markFrom, markTo, new CalloutBadgeWidget(canon, customTitle || null));
            }
            return;
          }
          for (let n = firstLine.number; n <= lastLineNum; n++) addLine(state.doc.line(n).from, "cm-quote-line");
          return;
        }

        case "QuoteMark": {
          if (!isLineActive(from)) {
            const end = state.doc.sliceString(to, to + 1) === " " ? to + 1 : to;
            addHide(from, end);
          }
          return false;
        }

        case "CodeBlock":
        case "FencedCode": {
          const firstLine = state.doc.lineAt(from);
          const lastLine = state.doc.lineAt(Math.max(from, to - 1));
          // 取语言标识
          let lang = "";
          for (let c = node.node.firstChild; c; c = c.nextSibling) {
            if (c.name === "CodeInfo") lang = state.doc.sliceString(c.from, c.to).trim().toLowerCase();
          }
          const indented = name === "CodeBlock";
          if (indented && ext.footnoteDefs.some(def => def.to < from &&
            /^(?:\s*\n)*(?:[ \t]+[^\n]*\n)*\s*$/.test(state.doc.sliceString(def.to, from)))) {
            for (let n = firstLine.number; n <= lastLine.number; n++) addLine(state.doc.line(n).from, "cm-footnote-def");
            return false;
          }
          const active = isRangeActive(from, to);
          const lines = [];
          const closed = !indented && node.node.getChildren("CodeMark").length > 1;
          for (let n = firstLine.number + (indented ? 0 : 1); n <= lastLine.number - (closed ? 1 : 0); n++) {
            const text = state.doc.line(n).text;
            lines.push(indented ? text.replace(/^(?: {4}|\t)/, "") : text);
          }
          const source = state.doc.sliceString(firstLine.from, lastLine.to);
          if (!active && node.node.parent?.name === "Document") {
            const language = lang.split(/\s+/)[0];
            const code = lines.join("\n");
            const widget = language === "mermaid" && closed
              ? new MermaidWidget(code, source) : new CodeWidget(language, code, source, indented, state.readOnly);
            decos.push({
              from: firstLine.from, to: lastLine.to, deco: Decoration.replace({ widget, block: true }),
            });
            return false;
          }
          for (let n = firstLine.number; n <= lastLine.number; n++) {
            let cls = "cm-codeblock-line";
            if (n === firstLine.number) cls += " cm-codeblock-first";
            if (n === lastLine.number) cls += " cm-codeblock-last";
            addLine(state.doc.line(n).from, cls);
          }
          return false;
        }

        case "Table": {
          const first = state.doc.lineAt(from).number;
          const last = state.doc.lineAt(to).number;
          // 光标在表格内，或嵌套于引用/列表等块内 → 等宽源码（编辑态/降级）
          const model = !isRangeActive(from, to) ? buildTableModel(state, node.node, ext) : null;
          if (model) {
            // 离块即渲染：整体替换为 HTML 表格（块级 Widget，范围按行边界对齐）
            const source = state.doc.sliceString(from, to);
            decos.push({
              from: state.doc.line(first).from,
              to: state.doc.line(last).to,
              deco: Decoration.replace({ widget: new TableWidget(model, source), block: true }),
            });
          } else {
            for (let n = first; n <= last; n++) addLine(state.doc.line(n).from, "cm-table-line");
          }
          return false;
        }

        case "TaskMarker": {
          // "[ ]" / "[x]" → 复选框（光标在场也保持渲染，对齐 Typora）
          const checked = state.doc.sliceString(from, to).toLowerCase().includes("x");
          addWidgetReplace(from, to, new CheckboxWidget(checked, from, state.readOnly));
          return false;
        }

        case "HorizontalRule": {
          if (!isLineActive(from)) {
            const line = state.doc.lineAt(from);
            addWidgetReplace(line.from, line.to, new HRWidget());
          }
          return false;
        }

        default:
          return;
      }
    },
  });

  // 段落间距体系（美化第二阶段）：块之间的空行行高走 --editor-para-gap
  //（GitHub/Typora 式紧凑节奏，设置面板「段距」可调）。代码块/公式块内的空行
  // 是内容不参与；被块级 widget 整体替换的范围（表格等）内也无空行，无需排除
  const inBlockContent = (pos) =>
    codeRanges.some((r) => pos >= r.from && pos < r.to) ||
    extReplaces.some((r) => pos >= r.from && pos < r.to);
  for (let n = 1; n <= state.doc.lines; n++) {
    const line = state.doc.line(n);
    if (line.text.trim() === "" && !inBlockContent(line.from)) {
      addLine(line.from, "cm-sep-line");
    }
  }

  decos.sort((a, b) => a.from - b.from || a.deco.startSide - b.deco.startSide);
  const builder = new RangeSetBuilder();
  for (const d of decos) builder.add(d.from, d.to, d.deco);
  return builder.finish();
}

const refreshBlockHeights = StateEffect.define();

// CM normally learns block heights one viewport at a time. Dense tables can be
// five times taller than the one-line-per-row estimate. Measure a bounded set
// in one isolated layout pass, never in a scroll handler or the editable DOM.
export function measureDocumentBlocks(view) {
  if (view.destroyed || !view.contentDOM.clientWidth || document.documentElement.dataset.mode === "source") return;
  const samples = new Map();
  let budget = 2200, changed = false;
  for (const set of view.state.facet(EditorView.decorations)) {
    if (typeof set === "function") continue;
    set.between(0, view.state.doc.length, (_from, _to, deco) => {
      const block = deco.spec.widget;
      if (!(block instanceof TableWidget || block instanceof CodeWidget)) return;
      const { sizeKey, measured, source } = block;
      const cached = widgetHeightCache.get(sizeKey);
      if (cached) {
        if (measured !== cached) changed = true;
        return;
      }
      if (samples.has(sizeKey) || samples.size >= 100 || source.length > 90000) return;
      const cost = block instanceof TableWidget
        ? (block.model.rows.length + 1) * block.model.header.length
        : block.code.split("\n").length;
      if (cost > budget) return;
      budget -= cost;
      samples.set(sizeKey, block.toDOM(view, true));
    });
  }
  if (samples.size) {
    const host = document.createElement("div");
    const style = getComputedStyle(view.contentDOM);
    host.className = "cm-content";
    host.setAttribute("aria-hidden", "true");
    host.inert = true;
    host.style.cssText = "position:fixed;inset:0 auto auto 0;contain:strict;visibility:hidden;pointer-events:none;height:0;min-height:0;padding:0;margin:0;";
    host.style.width = (view.contentDOM.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)) + "px";
    host.style.fontFamily = style.fontFamily;
    host.append(...samples.values());
    view.dom.append(host);
    try {
      for (const [key, element] of samples) {
        const height = element.getBoundingClientRect().height;
        if (height > 0) {
          cachePut(widgetHeightCache, key, height, 300);
          changed = true;
        }
      }
    } finally {
      host.remove();
    }
  }
  if (changed) view.dispatch({effects:refreshBlockHeights.of(null)});
}

/**
 * 所见即所得装饰
 * @param {boolean} alwaysRender true=阅读模式：全部渲染、永不显露源码
 *
 * 注意：块级装饰（表格 Widget 的 block replace）不允许经由 ViewPlugin 提供
 * （CM6 抛 "Block decorations may not be specified via plugins"），
 * 必须通过 StateField + EditorView.decorations.from 走状态侧通道。
 */
export function wysiwyg(alwaysRender) {
  // (doc, tree) 引用级重活缓存：纯选区交易复用（doc/tree 引用均未变），
  // 文档变化或语法树推进时引用必变 → 自动失效重建（与下方 update 重建条件同口径）
  let scan = null;
  const scanOf = (state) => {
    const tree = syntaxTree(state);
    if (!scan || scan.doc !== state.doc || scan.tree !== tree) scan = computeScan(state);
    return scan.ext;
  };
  return StateField.define({
    create(state) {
      return buildDecorations(state, alwaysRender, scanOf(state));
    },
    update(deco, tr) {
      if (tr.docChanged || tr.selection || syntaxTree(tr.state) !== syntaxTree(tr.startState) ||
          tr.effects.some(e => e.is(refreshBlockHeights))) {
        return buildDecorations(tr.state, alwaysRender, scanOf(tr.state));
      }
      return deco;
    },
    provide: (field) => EditorView.decorations.from(field),
  });
}

// 测试导出（estimatedHeight/高度缓存断言用；产物引用同名类，无运行时差异）
export { MathWidget, TableWidget, ImageWidget, widgetHeightCache };
