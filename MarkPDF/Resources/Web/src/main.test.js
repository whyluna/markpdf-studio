// @vitest-environment jsdom
// 编辑器内核入口（src/main.js）生命周期测试（B1 回归）：
// 内容变更经 300ms 防抖上报；pagehide / visibilitychange(→hidden) 时
// 挂起的 contentChanged 必须立即发出（切标签/关标签销毁 webView 不丢尾巴）。
import { describe, it, expect, vi, beforeAll } from "vitest";
import { setSearchQuery, SearchQuery } from "@codemirror/search";

// mock 桥接层：直接断言 notify 调用（bridge.js 的 console mock 无法区分消息类型断言）
vi.mock("./bridge.js", () => ({
  notify: vi.fn(),
  respond: vi.fn(),
  request: vi.fn(() => Promise.resolve({})),
  onMessage: vi.fn(),
}));

import * as Bridge from "./bridge.js";

let view;

beforeAll(async () => {
  // jsdom 无 ResizeObserver/rAF（视 vitest 版本而定），补齐后 CM6 才能挂载
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  globalThis.requestAnimationFrame ??= (cb) => setTimeout(() => cb(Date.now()), 0);
  globalThis.cancelAnimationFrame ??= (id) => clearTimeout(id);
  // jsdom 的 Range 未实现几何 API，CM6 测量层（drawSelection）会调用；补空实现消除噪声
  Range.prototype.getClientRects ??= () => [];
  Range.prototype.getBoundingClientRect ??= () => ({
    x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0,
  });
  document.body.innerHTML = '<div id="editor"></div>';
  await import("./main.js");
  view = window.__cmView;
  expect(view).toBeTruthy();
});

function contentChangedCalls() {
  return Bridge.notify.mock.calls.filter(([type]) => type === "editor.contentChanged");
}

describe("main.js 防抖窗口兜底（B1）", () => {
  it("visibilitychange → hidden：挂起的 contentChanged 立即发出", () => {
    Bridge.notify.mockClear();
    view.dispatch({ changes: { from: 0, insert: "尾巴一" } });
    // 防抖 300ms 未到，不应已上报
    expect(contentChangedCalls()).toHaveLength(0);

    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "hidden",
    });
    document.dispatchEvent(new Event("visibilitychange"));

    const calls = contentChangedCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0][1].text).toContain("尾巴一");
  });

  it("pagehide：挂起的 contentChanged 立即发出", () => {
    Bridge.notify.mockClear();
    view.dispatch({ changes: { from: 0, insert: "尾巴二" } });
    expect(contentChangedCalls()).toHaveLength(0);

    window.dispatchEvent(new Event("pagehide"));

    const calls = contentChangedCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0][1].text).toContain("尾巴二");
  });

  it("无挂起变更时 pagehide 不发重复 contentChanged", () => {
    Bridge.notify.mockClear();
    window.dispatchEvent(new Event("pagehide"));
    expect(contentChangedCalls()).toHaveLength(0);
  });
});

// 批次四：editor.scrollToLine 对非整数/NaN/越界行号的防御（修复前 doc.line(0.5) 抛 RangeError）
describe("scrollToLine 行号防御", () => {
  const handler = () =>
    Bridge.onMessage.mock.calls.find(([type]) => type === "editor.scrollToLine")?.[1];

  beforeAll(() => {
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "一\n二\n三\n四\n五" } });
  });

  it("非整数/NaN/负数/越界：截尾取整后 clamp，不抛异常", () => {
    const h = handler();
    expect(h).toBeTruthy();
    expect(() => h({ line: 0.5 })).not.toThrow();
    expect(view.state.doc.lineAt(view.state.selection.main.head).number).toBe(1);
    h({ line: NaN });
    expect(view.state.doc.lineAt(view.state.selection.main.head).number).toBe(1);
    h({ line: 3.9 });
    expect(view.state.doc.lineAt(view.state.selection.main.head).number).toBe(3);
    h({ line: 9999 });
    expect(view.state.doc.lineAt(view.state.selection.main.head).number).toBe(5);
    h({ line: -5 });
    expect(view.state.doc.lineAt(view.state.selection.main.head).number).toBe(1);
  });
});

// 批次四：查找面板 ↑↓ 步进到末/首命中后回绕（修复前越过末命中即停）
describe("查找面板 ↑↓ 回绕", () => {
  // 构造面板内目标元素并派发按键（监听器要求 target 在 .cm-search 内）
  function pressSearchArrow(key) {
    const panel = document.createElement("div");
    panel.className = "cm-search";
    const input = document.createElement("input");
    panel.append(input);
    view.dom.append(panel);
    input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    panel.remove();
  }

  beforeAll(() => {
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "a x b x c" } });
    view.dispatch({ effects: setSearchQuery.of(new SearchQuery({ search: "x" })) });
  });

  it("末命中后 ↓ 回绕到首个；首命中前 ↑ 回绕到末个", () => {
    // 文档 "a x b x c"：两个命中 [2,3] 与 [6,7]
    view.dispatch({ selection: { anchor: 6, head: 7 } });
    pressSearchArrow("ArrowDown");
    expect([view.state.selection.main.anchor, view.state.selection.main.head]).toEqual([2, 3]);

    pressSearchArrow("ArrowUp");
    expect([view.state.selection.main.anchor, view.state.selection.main.head]).toEqual([6, 7]);
  });

  it("中间命中正常步进（不触发回绕）", () => {
    view.dispatch({ selection: { anchor: 2, head: 3 } });
    pressSearchArrow("ArrowDown");
    expect([view.state.selection.main.anchor, view.state.selection.main.head]).toEqual([6, 7]);
  });
});

// 批次四：图片粘贴失败（桥超时/FileReader 错误）经 console.error 留诊断（修复前完全静默）
describe("图片粘贴失败上报", () => {
  it("桥请求 reject → console.error 留诊断信息", async () => {
    Bridge.request.mockRejectedValueOnce(new Error("bridge timeout: editor.saveImage"));
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const e = new Event("paste", { bubbles: true, cancelable: true });
      e.clipboardData = {
        items: [
          {
            kind: "file",
            type: "image/png",
            getAsFile: () => new File(["x"], "a.png", { type: "image/png" }),
          },
        ],
      };
      view.dom.dispatchEvent(e);
      await vi.waitFor(() => expect(errSpy).toHaveBeenCalled());
      expect(String(errSpy.mock.calls[0][1])).toContain("editor.saveImage");
    } finally {
      errSpy.mockRestore();
    }
  });
});

// 表格渲染态链接：每个链接必须解析自己的 URL，不能按整个 Table widget 的位置查找
// （修复前 posAtDOM 对 widget 内所有链接都返回表格边界，⌘点击被拦截却不发 openLink）
describe("表格内 ⌘点击链接", () => {
  it("点击第二行链接只打开第二行 URL", async () => {
    const source = `| 论文 | 主线 |
| --- | --- |
| [Fiddler](https://arxiv.org/abs/2402.07033) | MoE |
| [HybriMoE](https://arxiv.org/abs/2504.05897) | 调度 |

正文`;
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: source },
      selection: { anchor: source.length },
    });
    await vi.waitFor(() => expect(view.dom.querySelectorAll(".cm-table-widget .cm-link")).toHaveLength(2));

    Bridge.notify.mockClear();
    const links = view.dom.querySelectorAll(".cm-table-widget .cm-link");
    links[1].dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, metaKey: true }));

    expect(Bridge.notify).toHaveBeenCalledWith("editor.openLink", { url: "https://arxiv.org/abs/2504.05897" });
  });

  it("表格渲染换行标签并隐藏链接标题，行内代码保留字面量", async () => {
    const source = `| 论文 | 状态 |
| --- | --- |
| **[论文](https://example.com "完整标题 $q$ ==备注=="   )**<br>2026<BR />==摘要==<br/>\`<br>\` | 开源 |

[正文链接](https://example.com "正文标题")

正文`;
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: source },
      selection: { anchor: source.length },
    });
    const cell = await vi.waitFor(() => {
      const rendered = view.dom.querySelector(".cm-table-widget td");
      expect(rendered).not.toBeNull();
      return rendered;
    });
    expect(cell.querySelectorAll("br")).toHaveLength(3);
    expect(cell.querySelector(".cm-inline-code").textContent).toBe("<br>");
    expect(cell.querySelector(".cm-highlight").textContent).toBe("摘要");
    const link = cell.querySelector(".cm-link");
    expect(link.textContent).toBe("论文");
    expect(link.dataset.linkUrl).toBe("https://example.com");
    expect(cell.textContent).toBe("论文2026摘要<br>");
    expect(view.contentDOM.textContent).not.toContain("正文标题");
  });
});

describe("文内自定义锚点", () => {
  it("表格链接按真实锚点跳转，跳过代码示例，标题链接仍可返回", async () => {
    const source = `## 研究方向总览

| 方向 |
| --- |
| [SSD](#dir-12) |

\`\`\`html
<a id="dir-12"></a>
\`\`\`

<a id="dir-12"></a>

## 12 SSD 写入准入与闪存耐久性

[返回研究方向总览](#研究方向总览)`;
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: source },
      selection: { anchor: 0 },
    });
    const jump = async (findLink) => {
      const link = await vi.waitFor(() => {
        const rendered = findLink();
        expect(rendered).toBeTruthy();
        return rendered;
      });
      link.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, metaKey: true }));
    };

    await jump(() => view.dom.querySelector('[data-link-url="#dir-12"]'));
    expect(view.state.doc.lineAt(view.state.selection.main.head).text).toBe("## 12 SSD 写入准入与闪存耐久性");
    expect(view.contentDOM.textContent.match(/<a id="dir-12"><\/a>/g)).toHaveLength(1);
    await jump(() => [...view.dom.querySelectorAll(".cm-link")]
      .find((link) => link.textContent === "返回研究方向总览"));
    expect(view.state.selection.main.head).toBe(0);
    expect(view.state.doc.toString()).toBe(source);
  });
});

// FR-AI.2：AI 助手编辑器动作的桥消息
describe("AI 助手桥消息（getSelection / replaceSelection）", () => {
  const handler = (type) =>
    Bridge.onMessage.mock.calls.find(([t]) => t === type)?.[1];

  it("getSelection：有选区应答文本与区间", () => {
    Bridge.respond.mockClear();
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: "选中我这段文字" },
      selection: { anchor: 0 },
    });
    view.dispatch({ selection: { anchor: 2, head: 5 } });
    handler("editor.getSelection")({}, "req-1");
    expect(Bridge.respond).toHaveBeenCalledWith("req-1", { text: "我这段", from: 2, to: 5 });
  });

  it("getSelection：无选区应答空文本", () => {
    Bridge.respond.mockClear();
    view.dispatch({ selection: { anchor: 1 } });
    handler("editor.getSelection")({}, "req-2");
    expect(Bridge.respond).toHaveBeenCalledWith("req-2", { text: "", from: 1, to: 1 });
  });

  it("replaceSelection：空选区拒绝且文档不变", () => {
    Bridge.respond.mockClear();
    const before = view.state.doc.toString();
    view.dispatch({ selection: { anchor: 0 } });
    handler("editor.replaceSelection")({ text: "不该出现" }, "req-3");
    expect(Bridge.respond).toHaveBeenCalledWith("req-3", { replaced: false });
    expect(view.state.doc.toString()).toBe(before);
  });

  it("replaceSelection：非空选区替换成功", () => {
    Bridge.respond.mockClear();
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: "abcdef" },
      selection: { anchor: 0 },
    });
    view.dispatch({ selection: { anchor: 1, head: 4 } });
    handler("editor.replaceSelection")({ text: "XY" }, "req-4");
    expect(Bridge.respond).toHaveBeenCalledWith("req-4", { replaced: true });
    expect(view.state.doc.toString()).toBe("aXYef");
  });
});

// FR-AI.5：AI 写作提案应用（applyEdits）——整文单事务替换，⌘Z 一步回应用前
describe("AI 写作提案应用（applyEdits）", () => {
  const handler = (type) =>
    Bridge.onMessage.mock.calls.find(([t]) => t === type)?.[1];

  it("整文替换并应答 applied；undo 一步回到应用前（历史不重置）", async () => {
    Bridge.respond.mockClear();
    const before = "# 旧文档\n\n中文内容 😀";
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: before } });
    handler("editor.applyEdits")({ text: "# 新文档\n\nAI 改写后" }, "req-ae1");
    expect(Bridge.respond).toHaveBeenCalledWith("req-ae1", { applied: true });
    expect(view.state.doc.toString()).toBe("# 新文档\n\nAI 改写后");
    const { undo } = await import("@codemirror/commands");
    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe(before);
  });

  it("缺 text 载荷按空文档处理（native 侧恒传 text，防御性口径）", () => {
    Bridge.respond.mockClear();
    handler("editor.applyEdits")({}, "req-ae2");
    expect(Bridge.respond).toHaveBeenCalledWith("req-ae2", { applied: true });
    expect(view.state.doc.toString()).toBe("");
  });
});

// FR-AI.6：AI 应用后改动行高亮——行装饰；任何文档变更即清除（继续输入淡出）
describe("AI 应用后改动行高亮（highlightLines）", () => {
  const handler = (type) =>
    Bridge.onMessage.mock.calls.find(([t]) => t === type)?.[1];

  it("设置指定行的高亮装饰；用户输入后清除", () => {
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "一\n二\n三\n四\n五" } });
    handler("editor.highlightLines")({ ranges: [[2, 3]] });
    const domLines = [...view.dom.querySelectorAll(".cm-line.cm-ai-change")];
    expect(domLines).toHaveLength(2);

    view.dispatch({ changes: { from: 0, insert: "新" } });
    const after = [...view.dom.querySelectorAll(".cm-line.cm-ai-change")];
    expect(after).toHaveLength(0);
  });

  it("越界行号被忽略，不抛错", () => {
    expect(() => handler("editor.highlightLines")({ ranges: [[0, 99]] })).not.toThrow();
  });

  it("按 Esc 清除高亮（不影响内容）", () => {
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "行一\n行二\n行三" } });
    handler("editor.highlightLines")({ ranges: [[1, 3]] });
    expect(view.dom.querySelectorAll(".cm-line.cm-ai-change")).toHaveLength(3);
    view.contentDOM.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })
    );
    expect(view.dom.querySelectorAll(".cm-line.cm-ai-change")).toHaveLength(0);
    expect(view.state.doc.toString()).toBe("行一\n行二\n行三");
  });
});

describe("Native document sessions", () => {
  const receive = type => Bridge.onMessage.mock.calls.find(([name]) => name === "editor." + type)[1];
  it("keeps table expansion independent of the text measure in both rendered modes", () => {
    const text = "Intro\n\n|A|B|C|D|E|\n|-|-|-|-|-|\n|1|2|3|4|5|";
    receive("setContent")({ session:"width", text });
    const root = document.documentElement;
    for (const mode of ["wysiwyg", "reading"]) {
      receive("setMode")({ mode });
      for (const layout of ["fixed", "full"]) {
        for (const tableFullWidth of [false, true, false]) {
          receive("setTypography")({ layout, pageWidth:960, tableFullWidth });
          expect(root.classList.contains("full-tables")).toBe(tableFullWidth);
          expect(root.style.getPropertyValue("--editor-content-width")).toBe(layout === "full" ? "100%" : "960px");
          const table = view.contentDOM.querySelector(".table-scroll");
          expect(table.tabIndex).toBe(0);
          expect(table.querySelector("table").style.getPropertyValue("--table-measure")).toMatch(/em$/);
          expect(view.state.doc.toString()).toBe(text);
        }
      }
    }
    receive("setMode")({mode:"wysiwyg"});
  });

  it("handles keyboard language changes without duplicating aliases or editing the body", () => {
    const text = "Start\n\n~~~ts title\nlet x = 3\n~~~";
    receive("setContent")({session:"langs", text});
    const open = () => {
      view.contentDOM.querySelector(".code-picker").click();
      return document.querySelector(".language-list");
    };
    const list = open();
    const key = key => list.dispatchEvent(new KeyboardEvent("keydown", {key,bubbles:true}));
    expect(list.querySelector('[aria-selected="true"]').textContent).toBe("TypeScript");
    expect(list.querySelectorAll('[aria-selected="true"]')).toHaveLength(1);
    expect([...list.children].filter(el => el.textContent === "TypeScript")).toHaveLength(1);
    list.dispatchEvent(new Event("scroll"));
    expect(list.isConnected).toBe(true);
    key("p"); key("y"); key("Enter");
    expect(view.state.doc.toString()).toBe(text.replace("~~~ts ", "~~~python "));
    expect(list.isConnected).toBe(false);
    const next = open();
    next.dispatchEvent(new KeyboardEvent("keydown", {key:"Escape"}));
    expect(next.isConnected).toBe(false);
    const final = open();
    receive("setMode")({ mode:"reading" });
    expect(final.isConnected).toBe(false);
    expect(view.contentDOM.querySelector(".code-picker")).toBeNull();
    receive("setMode")({ mode:"wysiwyg" });
  });

  it("fades only table edges with offscreen cells", () => {
    receive("setContent")({session:"edges", text:"Intro\n\n|A|B|\n|-|-|\n|1|2|"});
    const scroll = view.contentDOM.querySelector(".table-scroll");
    const frame = scroll.closest(".cm-table-widget");
    Object.defineProperties(scroll, {clientWidth:{value:500}, scrollWidth:{value:815}});
    for (const [offset,left,right] of [[0,false,true],[75,true,true],[315,true,false]]) {
      scroll.scrollLeft = offset;
      scroll.dispatchEvent(new Event("scroll"));
      expect(frame.hasAttribute("data-more-left")).toBe(left);
      expect(frame.hasAttribute("data-more-right")).toBe(right);
    }
  });

  it("preserves source, highlighting and per-block overrides when toggling code tools", async () => {
    const code = "const x: number = 1;\n\n// 示例";
    const text = "Intro\n\n~~~ts\n" + code + "\n~~~\n\n~~~diff\n-before\n+after\n~~~";
    receive("setContent")({session:"code", text});
    const panels = view.contentDOM.querySelectorAll(".code-panel");
    const first = panels[0];
    expect(first.querySelector(".language-name").textContent).toBe("TypeScript");
    expect(first.querySelector(".syntax-comment").textContent).toBe("// 示例");
    expect(panels[1].querySelector(".added").textContent).toBe("+after");
    expect(panels[1].querySelector(".removed").textContent).toBe("-before");
    const numbers = first.querySelector(".toggle-numbers");
    const wrap = first.querySelector(".toggle-wrap");
    expect(numbers.getAttribute("aria-pressed")).toBe("false");
    expect(wrap.getAttribute("aria-pressed")).toBe("true");
    numbers.click();
    wrap.click();
    receive("setTypography")({layout:"fixed", numbers:false, wrap:true});
    expect(numbers.getAttribute("aria-pressed")).toBe("true");
    expect(wrap.getAttribute("aria-pressed")).toBe("false");
    expect(panels[1].querySelector(".toggle-numbers").getAttribute("aria-pressed")).toBe("false");
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    try {
      first.querySelector(".copy-code").click();
      await Promise.resolve();
      expect(writeText).toHaveBeenCalledWith(code);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(view.state.doc.toString()).toBe(text);
  });

  it("sends the last edit immediately, but not a load echo", () => {
    Bridge.notify.mockClear();
    receive("setContent")({ session:"draft-a", text:"one\r\ntwo" });
    Bridge.notify.mockClear();
    receive("insertAtCursor")({ text:"!" });
    receive("setContent")({ session:"draft-b", text:"other" });
    const changes = contentChangedCalls();
    expect(changes).toHaveLength(1);
    expect(changes[0][1].session).toBe("draft-a");
    expect(changes[0][1].text).toContain("!");
  });
  it("reconfigures interactive widgets on mode changes without mutating text", () => {
    const text = "start\n\n- [ ] todo\n\n~~~js\ncode\n~~~";
    receive("setContent")({ session:"test", text });
    for (const mode of ["wysiwyg","reading","wysiwyg","source","reading"]) {
      receive("setMode")({ mode });
      if (mode === "source") continue;
      const box = view.contentDOM.querySelector("input");
      expect(box.disabled).toBe(mode === "reading");
      expect(!!view.contentDOM.querySelector(".code-picker")).toBe(mode !== "reading");
      if (mode === "reading") {
        receive("applyEdits")({text:"no"},"readonly");
        receive("insertAtCursor")({text:"no"});
      }
      expect(view.state.doc.toString()).toBe(text);
    }
  });
});
