// @vitest-environment jsdom
import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { wysiwyg } from "./wysiwyg.js";
import { columnMetrics } from "./blocks.js";
import { documentFeatures } from "./research.js";

let view;
function show(doc, reading = true) {
  view?.destroy();
  view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc, selection: {anchor:doc.length},
      extensions:[markdown({base:markdownLanguage}),EditorState.readOnly.of(reading),wysiwyg(reading)],
    }),
  });
  return view.contentDOM;
}
beforeAll(() => {
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
  Range.prototype.getClientRects ??= () => [];
  Range.prototype.getBoundingClientRect ??= () => ({x:0,y:0,left:0,right:0,top:0,bottom:0,width:0,height:0});
});
afterAll(() => view?.destroy());

describe("Reading, copying and editing", () => {
  it.each([true,false])("previews the clicked occurrence without moving the caret (reading=%s)", reading => {
    const doc = "![A](https://example.org/a.png)\n\n![B](https://example.org/a.png)\n\nend";
    const root = show(doc, reading);
    const image = root.querySelectorAll(".cm-rendered-image")[1];
    expect(!!root.querySelector(".cm-image-edit")).toBe(!reading);
    const down = new MouseEvent("mousedown",{button:0,cancelable:true,bubbles:true});
    image.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);
    image.click();
    const frame=document.querySelector(".cm-lightbox");
    expect(frame.querySelector(".cm-lightbox-caption").textContent).toBe("B");
    frame.dispatchEvent(new KeyboardEvent("keydown",{key:"ArrowLeft"}));
    expect(frame.querySelector(".cm-lightbox-caption").textContent).toBe("A");
    frame.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape"}));
    expect(document.querySelector(".cm-lightbox")).toBeNull();
    expect(view.state.selection.main.head).toBe(doc.length);
    expect(view.state.doc.toString()).toBe(doc);
  });
  it.each(["pencil","option"])("exposes the source only via an explicit edit action (%s)", action => {
    const doc = "intro\n\n![A](https://example.org/a.png)\n\nend";
    const root = show(doc,false);
    if (action==="option") root.querySelector(".cm-rendered-image").dispatchEvent(new MouseEvent("click",{altKey:true,bubbles:true}));
    else root.querySelector(".cm-image-edit").click();
    expect(view.state.selection.main.head).toBe(doc.indexOf("![")+2);
    expect(root.textContent).toContain("![A]");
    expect(document.querySelector(".cm-lightbox")).toBeNull();
  });
  it("allows retrying failed images without opening the source", () => {
    const root = show("![missing](https://example.org/missing.png)\n\nend",false);
    const img = root.querySelector(".cm-rendered-image");
    img.onerror();
    img.onerror();
    root.querySelector(".cm-image-broken button").click();
    expect(root.querySelector(".cm-rendered-image").alt).toBe("missing");
    expect(root.querySelector(".cm-image-broken")).toBeNull();
  });
  it("reading mode cannot change task marks or code languages", () => {
    const doc = "- [ ] task\n\n~~~js\nf()\n~~~";
    const root = show(doc);
    const box = root.querySelector("input");
    expect(box.disabled).toBe(true);
    box.dispatchEvent(new MouseEvent("mousedown", {bubbles:true}));
    expect(root.querySelector(".code-picker")).toBeNull();
    expect(view.state.doc.toString()).toBe(doc);
  });
  it("a single click leaves the table rendered; double click selects the right source cell", () => {
    const doc = "| name | instrument |\n|---|---|\n| A | violin |\n\nend";
    const root = show(doc, false);
    const td = root.querySelector("td:nth-child(2)");
    td.dispatchEvent(new MouseEvent("mousedown", {bubbles:true}));
    expect(view.state.selection.main.head).toBe(doc.length);
    td.dispatchEvent(new MouseEvent("dblclick", {bubbles:true}));
    expect(view.state.selection.main.head).toBe(doc.indexOf("violin"));
  });
  it("retains links, alignment, escaped pipes, and notes inside tables", () => {
    const root = show("| A | B | C |\n|:---|:---:|---:|\n| a\\|b | https://example.org | x[^a] |\n\n[^a]: Note");
    const cells = [...root.querySelectorAll("td")];
    expect(cells.map(c => c.style.textAlign)).toEqual(["left","center","right"]);
    expect(cells[0].textContent).toBe("a|b");
    expect(cells[1].querySelector(".cm-link").dataset.linkUrl).toBe("https://example.org");
    expect(cells[2].querySelector("sup").textContent).toBe("[1]");
  });
  it("wraps nested tables without exposing quote markers or delimiter lines", () => {
    const root = show("> | A | B |\n> |---|---|\n> | X | Y |");
    expect(root.querySelectorAll("td")).toHaveLength(2);
    expect(root.textContent).not.toContain("---");
  });
  it("retains short identifiers in the table sizing model", () => {
    const m = columnMetrics([[[{text:"论文"}]], [[{text:"Sarathi-Serve"}]]]);
    expect(m[0].min).toBeGreaterThan(10);
  });
  it("resolves references, escapes and automatic links", () => {
    const root = show("[**Docs**][d] www.example.org <mail@example.org> \\* &amp; x<br>y\n\n[d]: https://example.org");
    expect(root.querySelector(".cm-strong").textContent).toBe("Docs");
    expect([...root.querySelectorAll("[data-link-url]")].map(n => n.dataset.linkUrl))
      .toEqual(["https://example.org","https://www.example.org","mailto:mail@example.org"]);
    expect(root.textContent).toContain("* & xy");
    expect(root.textContent).not.toContain("[d]");
  });
  it("keeps incomplete and nested code intact without interpreting directives", () => {
    const root = show("# heading\n\n~~~~md\n[TOC]\n~~~\nlast line");
    expect([...root.querySelectorAll(".code-row")].map(n => n.textContent)).toEqual(["[TOC]", "~~~", "last line"]);
    expect(root.querySelector(".cm-toc")).toBeNull();
  });
  it("does not interpret embedded HTML in disclosures", () => {
    const root = show("---\ntitle: Doc\n---\n\n<details><summary>More</summary>\n<img src=x>\n</details>\n\n<kbd>⌘S</kbd>");
    expect(root.querySelectorAll("details")).toHaveLength(2);
    expect(root.querySelector("details img, img[src]")).toBeNull();
    expect(root.querySelector(".cm-key").textContent).toBe("⌘S");
  });
  it("links local citations and labelled equations while retaining unknown references", () => {
    const root = show("See [@key] and \\eqref{eq:a}.\n\n$$x+y\\label{eq:a}$$\n\n[@key]: Example");
    expect(root.querySelector('[data-link-url="#eq:a"]').textContent).toBe("(1)");
    expect(root.querySelector('[data-link-url="#ref-key"]').textContent).toBe("[1]");
    expect(documentFeatures("[@missing]", []).citations).toEqual([]);
  });
});
