import { WidgetType } from "@codemirror/view";
import { LanguageDescription } from "@codemirror/language";
import { highlightTree, tagHighlighter, tags as t } from "@lezer/highlight";
import { docContext } from "./doccontext.js";
import { t as label } from "./strings.js";

const tokens = tagHighlighter([
  { tag: [t.comment, t.docComment], class: "syntax-comment" },
  { tag: [t.keyword, t.modifier, t.controlKeyword], class: "syntax-key" },
  { tag: [t.string, t.special(t.string), t.regexp], class: "syntax-string" },
  { tag: [t.atom, t.number, t.bool, t.literal], class: "syntax-number" },
  { tag: [t.typeName, t.className, t.tagName], class: "syntax-type" },
  { tag: [t.function(t.variableName), t.function(t.propertyName)], class: "syntax-function" },
  { tag: [t.propertyName, t.attributeName], class: "syntax-property" },
  { tag: t.operator, class: "syntax-op" },
  { tag: [t.special(t.variableName), t.standard(t.variableName)], class: "syntax-type" },
  { tag: t.variableName, class: "syntax-variable" },
  { tag: t.inserted, class: "syntax-add" },
  { tag: t.deleted, class: "syntax-del" },
]);

const languageNames = new Map(Object.entries({
  bash:"Shell", cpp:"C++", c:"C", cuda:"CUDA", javascript:"JavaScript", typescript:"TypeScript",
  json:"JSON", yaml:"YAML", sql:"SQL", html:"HTML", css:"CSS", xml:"XML", toml:"TOML",
  markdown:"Markdown", md:"Markdown", ini:"INI", http:"HTTP", r:"R", plaintext:"Text",
  powershell:"PowerShell", nginx:"NGINX", dockerfile:"Dockerfile", matlab:"MATLAB",
}));

function languageName(name) {
  if (!name) return "Text";
  return languageNames.get(name) ?? name.charAt(0).toUpperCase() + name.slice(1);
}

// Stroke icons stay crisp on both Retina and standard displays.
const paths = {
  language: "M6 5 2 9l4 4m8-8 4 4-4 4M11.5 2.5l-3 13",
  numbers: "M2 3h1v4M2 7h2M2 11.5c0-2 3-2 3 0 0 1.2-2.8 2.5-3 3.5h3M8 5h9M8 12.5h9",
  wrap: "M2 4h15M2 9h12a3 3 0 1 1 0 6h-4m2-2-2 2 2 2M2 15h4",
  copy: "M8 6h7a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2ZM12 3H5a2 2 0 0 0-2 2v7",
  check: "m3 10 4 4L17 4",
  error: "M10 3v8M10 15v.5",
};

function glyph(key) {
  const ns = "http://www.w3.org/2000/svg";
  const icon = document.createElementNS(ns, "svg");
  icon.setAttribute("viewBox", "0 0 20 20");
  icon.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", paths[key]);
  icon.append(path);
  return icon;
}

function el(tag, cls, text) {
  const element = document.createElement(tag);
  element.className = cls;
  if (text != null) element.textContent = text;
  return element;
}

export function button(title, text, action) {
  const btn = el("button", "block-tool", text);
  btn.type = "button";
  btn.title = title;
  btn.setAttribute("aria-label", title);
  btn.addEventListener("click", () => action(btn));
  return btn;
}

export async function copyText(btn, text) {
  let ok = false;
  try {
    await navigator.clipboard.writeText(text);
    ok = true;
  } catch {
    const input = el("textarea", "clipboard-source");
    input.value = text;
    document.body.append(input);
    input.select();
    try { ok = document.execCommand("copy"); } catch { /* unsupported */ }
    input.remove();
  }
  const initial = [...btn.childNodes];
  btn.replaceChildren(glyph(ok ? "check" : "error"));
  btn.disabled = true;
  setTimeout(() => { btn.replaceChildren(...initial); btn.disabled = false; }, 1200);
}

function codeLines(code, language, spec) {
  const pre = el("pre", "code-body");
  let row;
  function nextLine() {
    row = el("code", "code-row");
    pre.append(row);
  }
  nextLine();
  function segment(text, cls) {
    text.split("\n").forEach((part, i) => {
      if (i) nextLine();
      if (!part) return;
      if (/^(cuda|cu|cuh)$/.test(language) &&
          /^(__(global|shared|device|host|constant|syncthreads)__?|threadIdx|blockDim|blockIdx|gridDim|warpSize)$/.test(part))
        cls = "syntax-key";
      row.append(cls ? el("span", cls, part) : document.createTextNode(part));
    });
  }
  let cursor = 0;
  if (spec?.support && code.length < 200000) {
    const tree = spec.support.language.parser.parse(code);
    highlightTree(tree, tokens, (from, to, cls) => {
      segment(code.slice(cursor, from), "");
      segment(code.slice(from, to), cls);
      cursor = to;
    });
  }
  segment(code.slice(cursor), "");
  if (language === "diff") {
    for (const line of pre.children) {
      const first = line.textContent[0];
      if (first === "+" || first === "-") line.classList.add(first === "+" ? "added" : "removed");
    }
  }
  return pre;
}

// Keep the accessible toggle state in sync with CSS, including per-block overrides.
export function syncCodeTools(block) {
  const root = document.documentElement.classList;
  for (const [key, fallback] of [["numbers", root.contains("show-numbers")], ["wrap", !root.contains("no-wrap")]]) {
    const enabled = block.dataset[key] ? block.dataset[key] === "on" : fallback;
    block.querySelector(".toggle-" + key).setAttribute("aria-pressed", String(enabled));
  }
}

// A native macOS select menu expands while scrolling. Mount a single bounded
// list outside the code panel so neither its clipping nor CM's layout changes.
let languageMenu;
function showLanguages(trigger, current, choose) {
  if (languageMenu?.trigger === trigger) return languageMenu.close();
  languageMenu?.close();
  const values = [...new Set(["", ...(docContext.codeLanguages ?? []).map(l => l.name)])];
  if (!values.includes(current)) values.unshift(current);
  const list = el("div", "language-list");
  list.tabIndex = -1;
  list.id = "code-languages";
  list.setAttribute("role", "listbox");
  list.setAttribute("aria-label", label("language"));
  trigger.setAttribute("aria-expanded", "true");
  trigger.setAttribute("aria-controls", list.id);
  const items = values.map((value, i) => {
    const item = el("div", "language-option", languageName(value));
    item.id = list.id + "-" + i;
    item.setAttribute("role", "option");
    item.setAttribute("aria-selected", String(value === current));
    item.onpointermove = () => highlight(i, false);
    item.onclick = () => select(i);
    list.append(item);
    return item;
  });
  const rect = trigger.getBoundingClientRect();
  const below = window.innerHeight - rect.bottom;
  const above = rect.top;
  const down = below >= 282 || below >= above;
  list.style.maxHeight = Math.max(32, (down ? below : above) - 14) + "px";
  list.style[down ? "top" : "bottom"] = (down ? rect.bottom : window.innerHeight - rect.top) + 6 + "px";
  list.style.left = Math.max(8, Math.min(rect.left - 12, window.innerWidth - 204)) + "px";
  document.body.append(list);
  const listeners = new AbortController();
  const { signal } = listeners;
  function close(restore = false) {
    listeners.abort();
    trigger.setAttribute("aria-expanded", "false");
    trigger.removeAttribute("aria-controls");
    languageMenu = null;
    list.remove();
    if (restore && trigger.isConnected) trigger.focus({ preventScroll:true });
  }
  languageMenu = { trigger, close };
  function select(i) {
    close(true);
    if (values[i] !== current) choose(values[i]);
  }
  let active = -1;
  function highlight(i, reveal = true) {
    items[active]?.classList.remove("active");
    active = Math.max(0, Math.min(items.length - 1, i));
    const item = items[active];
    item.classList.add("active");
    list.setAttribute("aria-activedescendant", item.id);
    if (!reveal) return;
    const top = item.offsetTop, bottom = top + item.offsetHeight;
    if (top < list.scrollTop + 5) list.scrollTop = top - 5;
    if (bottom > list.scrollTop + list.clientHeight - 5) list.scrollTop = bottom - list.clientHeight + 5;
  }
  let prefix = "", typedAt = 0;
  list.onkeydown = e => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === "Tab") { close(true); return; }
    const targets = {ArrowUp:active-1, ArrowDown:active+1, PageUp:active-8, PageDown:active+8,
      Home:0, End:items.length-1};
    e.preventDefault();
    if (e.key === "Escape") return close(true);
    if (e.key === "Enter" || e.key === " ") return select(active);
    if (Object.hasOwn(targets, e.key)) return highlight(targets[e.key]);
    if (e.key.length === 1) {
      prefix = (e.timeStamp - typedAt < 700 ? prefix : "") + e.key.toLowerCase();
      typedAt = e.timeStamp;
      const match = items.findIndex(it => it.textContent.toLowerCase().startsWith(prefix));
      if (match >= 0) highlight(match);
    }
  };
  const outside = e => {
    if (!list.contains(e.target) && !trigger.contains(e.target)) close();
  };
  document.addEventListener("pointerdown", outside, {capture:true, signal});
  document.addEventListener("focusin", outside, {capture:true, signal});
  document.addEventListener("scroll", outside, {capture:true, signal});
  window.addEventListener("resize", () => close(), {signal});
  window.addEventListener("blur", () => close(), {signal});
  list.focus({preventScroll:true});
  highlight(values.indexOf(current));
}

// Cached CSS pixel heights for off-screen blocks in this editor's layout.
export const widgetHeightCache = new Map();

export class CodeWidget extends WidgetType {
  constructor(lang, code, source, indented = false, readOnly = false) {
    super();
    this.lang = lang;
    this.code = code;
    this.source = source;
    this.indented = indented;
    this.readOnly = readOnly;
    this.sizeKey = "c:" + source;
    this.measured = widgetHeightCache.get(this.sizeKey);
  }
  eq(o) { return this.measured === o.measured && this.sameContent(o); }
  updateDOM(dom, view, previous) {
    // Changing the height estimate must not reset selection, language menu or local toggles.
    return this.sameContent(previous);
  }
  sameContent(o) { return this.source === o.source && this.indented === o.indented && this.readOnly === o.readOnly; }
  get estimatedHeight() { return this.measured ?? 68 + this.code.split("\n").length * 24; }
  toDOM(view, measuring = false) {
    const block = el("div", "code-panel");
    block.style.setProperty("--digits", Math.max(2, String(this.code.split("\n").length).length));
    const bar = el("div", "code-toolbar");
    if (measuring) {
      block.append(bar, codeLines(this.code, this.lang, null));
      return block;
    }
    const spec = this.lang ? LanguageDescription.matchLanguageName(docContext.codeLanguages ?? [], this.lang, false) : null;
    const language = spec?.name || this.lang || "text";
    const name = el("span", "code-language");
    name.append(glyph("language"), el("span", "language-name", languageName(language)));
    bar.append(name);
    if (!view.state.readOnly && !this.indented) {
      const picker = el("button", "code-picker");
      picker.type = "button";
      picker.setAttribute("aria-label", label("language") + " · " + languageName(language));
      picker.setAttribute("aria-haspopup", "listbox");
      picker.setAttribute("aria-expanded", "false");
      name.append(picker);
      name.classList.add("editable");
      const current = spec?.name ?? (language === "text" ? "" : this.lang);
      picker.onclick = () => showLanguages(picker, current, value => {
        if (view.state.readOnly || !block.isConnected) return;
        const line = view.state.doc.lineAt(view.posAtDOM(block));
        const match = /^(\s*(?:\x60{3,}|~{3,})\s*)(\S*)/.exec(line.text);
        if (match) view.dispatch({ changes: {
          from: line.from + match[1].length, to: line.from + match[0].length, insert: value,
        } });
      });
    }
    const tools = el("div", "block-tools");
    for (const [key, css] of [["lineNumbers", "numbers"], ["wrap", "wrap"]]) {
      const btn = button(label(key), "", (b) => {
        const on = b.getAttribute("aria-pressed") !== "true";
        block.dataset[css] = on ? "on" : "off";
        b.setAttribute("aria-pressed", String(on));
        view.requestMeasure();
      });
      btn.append(glyph(css));
      btn.classList.add("toggle-" + css);
      tools.append(btn);
    }
    const copy = button(label("copyCode"), "", b => copyText(b, this.code));
    copy.classList.add("copy-code");
    copy.append(glyph("copy"), el("span", "", label("copy")));
    tools.append(copy);
    bar.append(tools);
    block.append(bar, codeLines(this.code, language, spec));
    syncCodeTools(block);
    if (!view.state.readOnly) block.addEventListener("click", (event) => {
      if (event.target.closest(".code-toolbar") || !window.getSelection()?.isCollapsed) return;
      const row = event.target.closest(".code-row");
      if (!row) return;
      const lineNo = view.state.doc.lineAt(view.posAtDOM(block)).number +
        Array.prototype.indexOf.call(row.parentNode.children, row) + (this.indented ? 0 : 1);
      const line = view.state.doc.line(Math.min(lineNo, view.state.doc.lines));
      const range = document.caretRangeFromPoint?.(event.clientX, event.clientY);
      let column = 0;
      if (range && row.contains(range.startContainer)) {
        const before = document.createRange();
        before.selectNodeContents(row);
        before.setEnd(range.startContainer, range.startOffset);
        column = before.toString().length;
      }
      view.dispatch({ selection: { anchor: Math.min(line.to, line.from + column + (this.indented ? 4 : 0)) } });
      view.focus();
    });
    return block;
  }
  destroy(dom) {
    if (languageMenu && dom.contains(languageMenu.trigger)) languageMenu.close();
  }
}

export function columnMetrics(rows) {
  const width = text => Array.from(text).reduce((n, c) => n + (c.codePointAt(0) > 255 ? 1 : .56), 0);
  return rows[0].map((_, index) => {
    const cells = rows.map(row => (row[index] ?? []).map(s => s.lineBreak ? "\n" : s.text ?? s.latex ?? "").join(""));
    const longestWord = Math.max(0, ...cells.map(value =>
      Math.max(0, ...(value.match(/[A-Za-z0-9_+.-]+/g) ?? []).map(width))));
    const short = Math.max(0, ...cells.map(width));
    const min = Math.max(6, Math.min(16, Math.max(width(cells[0]), short <= 9 ? short : 0, longestWord * 1.1) + 2.3));
    const weight = Math.max(min, Math.min(42, Math.sqrt(Math.max(...cells.map(width))) * 3.65));
    return { min, weight };
  });
}
