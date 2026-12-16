// Executed only by the isolated WKWebView for PDF export. Coordinates are points.
const original = document.querySelector(".cm-content");
const nodes = [...original.children];
for (const details of original.querySelectorAll("details")) details.open = true;
const style = document.createElement("style");
style.textContent = `
html,body {margin:0!important;width:595px;height:auto!important;display:block!important}
.sheet {width:595px;height:842px;box-sizing:border-box;padding:44px 42px;overflow:hidden}
.sheet .cm-content {font:12px/1.65 var(--editor-font);padding:0!important;white-space:pre-wrap}
.sheet .cm-line {padding-inline:0;overflow-wrap:anywhere}
.sheet .cm-table-widget {contain:none}
.sheet .table-scroll,.sheet .code-body,.sheet .cm-math-display {overflow:visible}
.sheet .cm-table-widget table {min-width:0;table-layout:fixed;font-size:10px;line-height:1.48}
.sheet :is(th,td) {min-width:0!important;overflow-wrap:anywhere!important;padding:5px 6px}
.sheet .code-row {white-space:pre-wrap!important;overflow-wrap:anywhere!important;min-width:0!important}
.sheet .cm-mermaid svg,.sheet img {max-height:660px;max-width:100%;object-fit:contain}
.sheet .cm-math-display .katex-display {overflow-wrap:anywhere}
.sheet .cm-footnote-def {font-size:10px}
.sheet .cm-toc-item {font-size:11px;line-height:19px}
.sheet .cm-line:empty {height:10px}
`;
document.head.append(style);
await Promise.race([
  Promise.all([document.fonts.ready, ...Array.from(document.images, i => i.decode())]),
  new Promise((_, reject) => setTimeout(() => reject(Error("Image timeout")), 12000))
]);
// Reserve the measured width of short identifiers and headers on narrow A4 pages.
// Take the difference from paragraph columns rather than breaking a name mid-word.
const canvas = document.createElement("canvas").getContext("2d");
canvas.font = '650 10px -apple-system, "PingFang SC", sans-serif';
for (const table of original.querySelectorAll("table")) {
  const cols = [...table.querySelectorAll("col")];
  const widths = cols.map(c => parseFloat(c.style.width) * 5.09);
  const minima = cols.map((_, i) => {
    const header = table.tHead?.rows[0]?.cells[i]?.textContent ?? "";
    let target = Math.min(76, canvas.measureText(header).width + 15);
    for (const row of table.rows) {
      const cell = row.cells[i];
      for (const link of cell.querySelectorAll(".cm-link")) {
        const width = canvas.measureText(link.textContent).width + 15;
        if (width <= 96) target = Math.max(target, width);
      }
    }
    return Math.max(42, target);
  });
  const excess = widths.reduce((n,w,i) => n + Math.max(0,minima[i]-w), 0);
  const spare = widths.reduce((n,w,i) => n + Math.max(0,w-minima[i]), 0);
  if (spare > excess) cols.forEach((col,i) => {
    const w = Math.max(widths[i],minima[i]) - excess * Math.max(0,widths[i]-minima[i]) / spare;
    col.style.width = w + "px";
  });
}
document.body.replaceChildren();
let page, count = 0;
function newPage() {
  const sheet = document.createElement("section");
  sheet.className = "sheet";
  page = document.createElement("div");
  page.className = "cm-content";
  sheet.append(page);
  document.body.append(sheet);
  count++;
}
const fits = (extra = 0) => page.getBoundingClientRect().height + extra <= 753;
function append(node, extra = 0) {
  page.append(node);
  if (!fits(extra) && page.childElementCount > 1) {
    newPage();
    page.append(node);
  }
}
function splitGroup(node, target, selector) {
  const group = node.matches(target) ? node : node.querySelector(target);
  const items = [...group.querySelectorAll(selector)];
  group.replaceChildren();
  const template = node.cloneNode(true);
  if (!items.length) { append(node); return; }
  let current = node;
  page.append(current);
  for (const item of items) {
    let body = (current.matches(target) ? current : current.querySelector(target));
    body.append(item);
    if (fits()) continue;
    item.remove();
    if (!body.childElementCount) current.remove();
    if (page.childElementCount) newPage();
    current = template.cloneNode(true);
    page.append(current);
    (current.matches(target) ? current : current.querySelector(target)).append(item);
    if (!fits()) throw Error("A single row exceeds the printable page height");
  }
}
newPage();
for (const node of nodes) {
  if (node.matches(".cm-widgetBuffer, .cm-hidden-def, .cm-gap")) continue;
  if (!page.childElementCount && node.matches(".cm-sep-line")) continue;
  if (node.matches(".cm-table-widget")) splitGroup(node, "tbody", "tr");
  else if (node.matches(".code-panel")) splitGroup(node, ".code-body", ".code-row");
  else if (node.matches(".cm-toc")) splitGroup(node, ".cm-toc", ".cm-toc-item");
  else {
    append(node, node.matches(".cm-h1,.cm-h2,.cm-h3") ? 108 : 0);
    if (node.matches(".cm-math-display") && node.scrollWidth > node.clientWidth)
      node.style.fontSize = Math.floor(120 * node.clientWidth / node.scrollWidth) / 10 + "px";
    if (!fits()) {
      // Split an unusually long paragraph at DOM text offsets, retaining inline marks.
      if (!node.matches(".cm-line") || !node.textContent.length) throw Error("Oversized document block");
      let rest = node;
      while (!fits()) {
        const range = document.createRange();
        range.selectNodeContents(rest);
        const text = document.createTreeWalker(rest, NodeFilter.SHOW_TEXT);
        let end = null;
        while (text.nextNode()) {
          const part = text.currentNode;
          range.setEnd(part, part.length);
          if (range.getBoundingClientRect().bottom - page.getBoundingClientRect().top > 720) {
            let lo = 0, hi = part.length;
            while (hi - lo > 1) {
              const mid = (lo + hi) >> 1;
              range.setEnd(part, mid);
              if (range.getBoundingClientRect().bottom - page.getBoundingClientRect().top <= 720) lo = mid;
              else hi = mid;
            }
            if (lo && /[\uD800-\uDBFF]/.test(part.data[lo-1])) lo--;
            end = [part, lo];
            break;
          }
        }
        if (!end) throw Error("Cannot paginate block");
        range.setEnd(...end);
        if (!range.toString().length) throw Error("Cannot paginate text");
        const next = rest.cloneNode(false);
        next.append(range.extractContents());
        rest.replaceWith(next);
        newPage();
        page.append(rest);
      }
    }
  }
}
await document.fonts.ready;
return count;
