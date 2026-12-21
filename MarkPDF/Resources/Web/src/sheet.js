import * as Bridge from "./bridge.js";
import { columnName, parseCSV, fieldValue } from "./csv.js";
import { TableView, numeric, statistics } from "./table-model.js";
import { TableSource } from "./table-source.js";
import { plot } from "./table-chart.js";
import "./sheet.css";

const $ = (id) => document.getElementById(id);
const grid = $("grid"),
  plane = $("plane"),
  cells = $("cells"),
  edit = $("edit"),
  value = $("value");
const headers = $("headers"),
  headerCells = $("headerCells"),
  numbers = $("numbers"),
  corner = $("corner");
const english = new URLSearchParams(location.search).get("lang") === "en";
const l = (zh, en) => (english ? en : zh);
let session,
  sheet,
  scale = 1,
  row = 0,
  col = 0,
  anchor = [0, 0],
  frozen = 1,
  fixedCols = 0;
let source,
  timer,
  snapshot,
  busy = false,
  cancel = false,
  statsCache = new Map(),
  blocked = false;
const panel = $("panel"),
  body = panel.querySelector("main");
let noticeTimer;
function notice(message) {
  const el = $("notice");
  el.textContent = message;
  el.hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => (el.hidden = true), 4200);
}
function problem(error) {
  const message = error?.message ?? String(error);
  if (panel.open) {
    let el = $("message");
    if (!el) {
      el = document.createElement("p");
      el.id = "message";
      body.append(el);
    }
    el.textContent = message;
  } else notice(message);
}
const safe =
  (fn) =>
  (...args) => {
    try {
      const result = fn(...args);
      if (result?.catch) result.catch(problem);
    } catch (err) {
      problem(err);
    }
  };
function savePrefs() {
  if (!source) return;
  source.request("prefs", { value: JSON.stringify(source.prefs) }).catch(problem);
}
function raw(r, c) {
  return sheet.raw(r, c);
}
function pretty(n) {
  return n == null ? "—" : Number(n.toPrecision(8)).toString();
}
function formatCell(r, c, el) {
  const v = sheet.get(r, c);
  const m = sheet.model;
  const style = m.style?.(sheet.rows[r], c);
  if (style?.b) el.style.fontWeight = "bold";
  if (style?.i) el.style.fontStyle = "italic";
  if ((sheet.header && !r) || !numeric(v)) return v;
  const { precision, notation, color, threshold } = source.prefs;
  if (color && color !== "off") {
    if (!statsCache.has(c))
      statsCache.set(
        c,
        statistics(sheet.values({ top: +sheet.header, bottom: sheet.rows.length - 1, left: c, right: c }), false),
      );
    const { min, max, mean, popSD } = statsCache.get(c);
    if (color === "heat" && max > min && !el.classList.contains("selected"))
      el.style.backgroundColor = "rgba(36,146,221," + (0.04 + (0.25 * (+v - min)) / (max - min)) + ")";
    if ((color === "outlier" && Math.abs(+v - mean) > 3 * popSD) || (color === "limit" && +v > threshold))
      el.classList.add("anomaly");
  }
  if (notation === "scientific") return (+v).toExponential(precision ?? 3);
  if (notation === "fixed") return (+v).toFixed(precision ?? 2);
  return v;
}
function summary() {
  const box = range(),
    area = (box.bottom - box.top + 1) * (box.right - box.left + 1);
  const type = sheet.model.valueType?.(sheet.rows[row], col);
  $("summary").textContent = type ?? "";
  if (area < 2) return;
  if (area > 150000) {
    $("summary").textContent = area + " 格 · 点统计查看";
    return;
  }
  const s = statistics(sheet.values(box), false);
  $("summary").textContent = s.count
    ? "数值 " +
      s.count +
      "    合计 " +
      pretty(s.sum) +
      "    平均 " +
      pretty(s.mean) +
      "    最小 " +
      pretty(s.min) +
      "    最大 " +
      pretty(s.max)
    : area + " 格";
}
let widths, edges, gutter, height, editing, frame, resizing, dragging;
let painted;
const clamp = (x, max) => Math.max(0, Math.min(max, x));
const send = (type, data) => Bridge.notify("editor." + type, { ...data, session });
const range = () => ({
  top: Math.min(anchor[0], row),
  bottom: Math.max(anchor[0], row),
  left: Math.min(anchor[1], col),
  right: Math.max(anchor[1], col),
});
function report() {
  send("csvState", {
    rows: sheet.rows.length,
    columns: sheet.columns,
    editing: !!editing || panel.open || document.activeElement === $("page"),
  });
}
function measure() {
  const ctx = document.createElement("canvas").getContext("2d");
  ctx.font = "500 13px -apple-system, sans-serif";
  widths = Array.from({ length: sheet.columns }, (_, c) => {
    let w = 95;
    for (let r = 0; r < Math.min(60, sheet.rows.length); r++) {
      w = Math.max(w, ctx.measureText(sheet.get(r, c).slice(0, 55)).width + 30);
    }
    return Math.min(310, Math.ceil(w));
  });
}
function layout() {
  painted = null;
  height = Math.round(31 * scale);
  gutter = Math.ceil(scale * Math.max(46, 20 + String(sheet.rows.length).length * 8));
  edges = [gutter];
  for (const w of widths) edges.push(edges.at(-1) + Math.round(w * scale));
  plane.style.fontSize = 13 * scale + "px";
  plane.style.height = (sheet.rows.length + 1) * height + "px";
  plane.style.width = edges.at(-1) + "px";
  plane.style.setProperty("--sheet-width", plane.style.width);
  plane.style.setProperty("--gutter", gutter + "px");
  frozen = Math.min(frozen, sheet.rows.length);
  fixedCols = Math.min(fixedCols, sheet.columns);
  plane.style.setProperty("--header-height", (frozen + 1) * height + "px");
  plane.style.setProperty("--frozen-width", edges[fixedCols] + "px");
  grid.setAttribute("aria-rowcount", sheet.rows.length);
  grid.setAttribute("aria-colcount", sheet.columns);
}
function columnAt(x) {
  let lo = 0,
    hi = widths.length;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (edges[mid] <= x) lo = mid;
    else hi = mid;
  }
  return lo;
}
function position(el, r, c) {
  const left = c < 0 ? 0 : edges[c];
  const top = (r + 1) * height;
  const width = c < 0 ? gutter : edges[c + 1] - edges[c];
  el.style.cssText = "left:" + left + "px;top:" + top + "px;width:" + width + "px;height:" + height + "px";
}
function render(scrollOnly = false) {
  if (!sheet) return;
  // Paint a few extra cells on both sides. Keep each layer mounted while
  // scrolling inside its buffer, especially the header during vertical scroll.
  const left = columnAt(grid.scrollLeft + gutter);
  const right = columnAt(grid.scrollLeft + grid.clientWidth);
  const top = Math.floor(grid.scrollTop / height);
  const bottom = Math.min(sheet.rows.length - 1, Math.ceil((grid.scrollTop + grid.clientHeight) / height));
  const firstRow = frozen;
  const previous = scrollOnly ? painted : null;
  const sameCols = previous && left >= previous.start && right <= previous.end;
  const sameRows = previous && Math.max(firstRow, top) >= previous.first && bottom <= previous.last;
  if (sameCols && sameRows) return;
  const start = sameCols ? previous.start : Math.max(0, left - 3);
  const end = sameCols ? previous.end : Math.min(sheet.columns - 1, right + 3);
  const first = sameRows ? previous.first : Math.max(firstRow, top - 6);
  const last = sameRows ? previous.last : Math.min(sheet.rows.length - 1, bottom + 6);
  painted = { ...previous, start, end, first, last };
  const bounds = range();
  const mapsMerges = !sheet.projected && sheet.model.merges?.();
  function cell(r, c) {
    const el = document.createElement("div");
    const header = r < 0 || c < 0;
    const text = r < 0 ? (c < 0 ? "" : columnName(c)) : c < 0 ? String(r + 1) : sheet.get(r, c);
    const classes = ["cell"];
    if (header) classes.push("axis");
    else if (r < frozen) classes.push("label");
    else if (r % 2 === 0) classes.push("stripe");
    if (!header && r !== 0 && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?%?$/.test(text))
      classes.push("number");
    if (
      (r < 0 || (r >= bounds.top && r <= bounds.bottom)) &&
      (c < 0 || (c >= bounds.left && c <= bounds.right)) &&
      (r >= 0 || c >= 0)
    )
      classes.push("selected");
    if (r === row && c === col) classes.push("current");
    el.className = classes.join(" ");
    el.dataset.row = r;
    el.dataset.col = c;
    el.setAttribute("role", r < 0 ? "columnheader" : c < 0 ? "rowheader" : "gridcell");
    if (!header) el.setAttribute("aria-label", columnName(c) + (r + 1) + " " + text);
    el.title = text;
    const span = document.createElement("span");
    span.textContent = text.replace(/[\n\r]+/g, " ↵ ");
    el.append(span);
    if (r < 0 && c >= 0) {
      const handle = document.createElement("div");
      handle.className = "handle";
      el.append(handle);
    }
    position(el, r, c);
    if (!header) {
      span.textContent = formatCell(r, c, el).replace(/[\n\r]+/g, " ↵ ");
      if (mapsMerges) {
        const merge = mapsMerges.find(({ s, e }) => s.r <= r && e.r >= r && s.c <= c && e.c >= c);
        if (merge) {
          if (merge.s.r !== r || merge.s.c !== c) el.hidden = true;
          else {
            el.style.width = edges[merge.e.c + 1] - edges[c] + "px";
            el.style.height = height * (merge.e.r - r + 1) + "px";
          }
        }
      }
    }
    return el;
  }
  function drawRows(layer, from, to, left, right) {
    const dom = document.createDocumentFragment();
    for (let r = from; r <= to; r++) {
      for (let c = left; c <= right; c++) dom.append(cell(r, c));
    }
    layer.replaceChildren(dom);
  }
  if (!previous) drawRows($("cornerCells"), -1, firstRow - 1, -1, fixedCols - 1);
  // Keep typical sheets' entire header ready for horizontal swipes. Bound
  // the DOM work for very wide datasets by keeping a viewport on either side.
  if (!previous || left < previous.headerStart || right > previous.headerEnd) {
    const pad = right - left + 1;
    painted.headerStart = sheet.columns <= 128 ? 0 : Math.max(0, left - pad);
    painted.headerEnd = sheet.columns <= 128 ? sheet.columns - 1 : Math.min(sheet.columns - 1, right + pad);
    drawRows(headerCells, -1, firstRow - 1, Math.max(fixedCols, painted.headerStart), painted.headerEnd);
  }
  if (!sameRows) drawRows($("numberCells"), first, last, -1, fixedCols - 1);
  drawRows(cells, first, last, Math.max(fixedCols, start), end);
  if (previous) return;
  if (editing === edit) position(edit, row, col);
  $("address").textContent = columnName(col) + (row + 1);
  if (!editing) value.value = raw(row, col);
  value.readOnly = sheet.readonly || !!(sheet.model.synthetic && !row);
  summary();
  $("undo").disabled = !sheet.undoStack.length;
  $("redo").disabled = !sheet.redoStack.length;
  if (source.batchUndo) $("undo").disabled = false;
  if (source.batchRedo) $("redo").disabled = false;
  $("freeze").setAttribute("aria-pressed", String(!!frozen));
}
function schedule() {
  if (frame) return;
  frame = requestAnimationFrame(() => {
    frame = 0;
    render(true);
  });
}
function select(r, c, extend = false, ensure = true) {
  row = clamp(r, sheet.rows.length - 1);
  col = clamp(c, sheet.columns - 1);
  if (!extend) anchor = [row, col];
  if (ensure) {
    const y = (row + 1) * height,
      header = (frozen + 1) * height;
    if (row >= frozen) {
      if (y < grid.scrollTop + header) grid.scrollTop = y - header;
      else if (y + height > grid.scrollTop + grid.clientHeight) grid.scrollTop = y + height - grid.clientHeight;
    }
    if (col >= fixedCols && edges[col] < grid.scrollLeft + edges[fixedCols])
      grid.scrollLeft = edges[col] - edges[fixedCols];
    else if (col >= fixedCols && edges[col + 1] > grid.scrollLeft + grid.clientWidth)
      grid.scrollLeft = edges[col + 1] - grid.clientWidth;
  }
  render();
}
function changed() {
  try {
    const next = source.snapshot(true);
    if (source.paged) {
      source.info.draft = false;
      source.batchRedo = null;
    }
    if (next !== snapshot) {
      snapshot = next;
      send("contentChanged", { text: snapshot });
    }
  } catch (error) {
    sheet.undo(false);
    problem(error);
  }
  statsCache.clear();
  if (sheet.columns !== widths.length) measure();
  layout();
  row = clamp(row, sheet.rows.length - 1);
  col = clamp(col, sheet.columns - 1);
  anchor = [row, col];
  status();
  report();
  render();
}
function begin(target, initial) {
  if (!sheet || editing === target || busy || blocked) return;
  if (sheet.readonly || sheet.rows[row] == null || (sheet.model.synthetic && !row)) {
    notice("此单元格只读");
    return;
  }
  finish();
  editing = target;
  target.value = initial ?? raw(row, col);
  if (target === edit) {
    (row < frozen ? (col < fixedCols ? corner : headers) : col < fixedCols ? numbers : plane).append(edit);
    edit.hidden = false;
    position(edit, row, col);
    edit.focus({ preventScroll: true });
    if (initial == null) edit.select();
  }
  report();
}
function finish(cancel = false) {
  if (!editing) return;
  const text = editing.value;
  editing = null;
  edit.hidden = true;
  // A textarea normalizes CRLF. A focus change alone must not modify a field.
  if (!cancel && text !== raw(row, col).replace(/\r\n?/g, "\n")) {
    try {
      sheet.write(row, col, [[text]]);
      changed();
    } catch (e) {
      problem(e);
      report();
      render();
    }
  } else {
    report();
    render();
  }
}
function zoom(to, point) {
  if (!sheet) return;
  const rect = grid.getBoundingClientRect();
  const x = point ? Math.max(gutter, point.x - rect.left) : gutter;
  const y = point ? Math.max(height, point.y - rect.top) : height;
  const left = grid.scrollLeft + x,
    top = grid.scrollTop + y;
  const c = columnAt(left),
    offset = (left - edges[c]) / (edges[c + 1] - edges[c]);
  const r = top / height;
  scale = to;
  layout();
  grid.scrollLeft = edges[c] + offset * (edges[c + 1] - edges[c]) - (point ? x : gutter);
  grid.scrollTop = height * r - (point ? y : height);
  // Several trackpad events can arrive before a single display refresh.
  // Keep geometry up-to-date for the next anchor, redraw the visible cells once.
  if (point) schedule();
  else render();
}
function changeStructure(action) {
  finish();
  if (busy || blocked) return;
  const remove = action.startsWith("remove");
  if (action.endsWith("Row")) {
    const i = action === "addRow" ? sheet.rows.length : row;
    sheet.row(i, remove);
    row = i;
  } else {
    const i = action === "addColumn" ? sheet.columns : col;
    sheet.column(i, remove);
    col = i;
  }
  changed();
  select(row, col);
  grid.focus({ preventScroll: true });
}
function command(action, text) {
  if (!sheet) return;
  if (action === "commit") {
    if (editing) {
      finish();
      grid.focus({ preventScroll: true });
    }
    return;
  }
  if (editing || panel.open || busy || blocked) return;
  if (sheet.readonly && ["clear", "cut", "paste", "undo", "redo"].includes(action)) return notice("当前视图只读");
  if (action === "find") return openFind();
  const box = range();
  switch (action) {
    case "all":
      anchor = [0, 0];
      select(sheet.rows.length - 1, sheet.columns - 1, true, false);
      return;
    case "copy":
    case "cut":
      send("csvCopy", { text: sheet.copy(box) });
      if (action === "copy") return;
      break;
    case "clear":
      break;
    case "undo":
    case "redo":
      if (sheet.undo(action === "redo")) changed();
      else if (source.paged) return batchUndo(action === "redo");
      return;
    case "paste": {
      if (typeof text !== "string") return;
      let values;
      try {
        values = parseCSV(text, "\t").rows.map((r) => r.fields.map(fieldValue));
      } catch {
        values = [[text]];
      }
      sheet.write(box.top, box.left, values);
      changed();
      return;
    }
    default:
      return;
  }
  sheet.write(
    box.top,
    box.left,
    Array.from({ length: box.bottom - box.top + 1 }, () => Array(box.right - box.left + 1).fill("")),
  );
  changed();
}
function button(id, title, action) {
  const item = $(id);
  item.title = title;
  item.setAttribute("aria-label", title);
  if (!item.textContent) item.textContent = title;
  item.onclick = safe(() => {
    if (sheet && !busy && !blocked) return action();
  });
}
button("undo", l("撤销", "Undo"), () => command("undo"));
button("redo", l("重做", "Redo"), () => command("redo"));
button("freeze", l("冻结首行", "Freeze row 1"), () => {
  finish();
  frozen = frozen ? 0 : 1;
  source.prefs.frozen = frozen;
  savePrefs();
  layout();
  render();
});
button("addRow", l("＋ 行", "+ Row"), () => changeStructure("addRow"));
button("addColumn", l("＋ 列", "+ Column"), () => changeStructure("addColumn"));
value.setAttribute("aria-label", l("单元格内容", "Cell contents"));
edit.setAttribute("aria-label", l("编辑单元格", "Edit cell"));
value.onfocus = () => begin(value);
for (const input of [value, edit]) {
  input.onblur = () => finish();
  input.oninput = () => {
    if (input === edit) value.value = edit.value;
  };
  input.onkeydown = (e) => {
    if (e.isComposing) return;
    if (e.key === "Enter" && e.altKey) {
      e.preventDefault();
      input.setRangeText("\n", input.selectionStart, input.selectionEnd, "end");
      return;
    }
    if (!["Escape", "Enter", "Tab"].includes(e.key)) return;
    e.preventDefault();
    e.stopPropagation();
    finish(e.key === "Escape");
    grid.focus({ preventScroll: true });
    const d = e.shiftKey ? -1 : 1;
    select(row + (e.key === "Enter" ? d : 0), col + (e.key === "Tab" ? d : 0));
  };
}
grid.onkeydown = (e) => {
  if (!sheet || editing || busy || blocked || e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
  const arrows = {
    ArrowLeft: [0, -1],
    ArrowRight: [0, 1],
    ArrowDown: [1, 0],
    ArrowUp: [-1, 0],
    Tab: [0, e.shiftKey ? -1 : 1],
  };
  if (Object.hasOwn(arrows, e.key)) {
    const [dy, dx] = arrows[e.key];
    select(row + dy, col + dx, e.shiftKey && e.key !== "Tab");
  } else if (e.key === "Enter" || e.key === "F2") begin(edit);
  else if (e.key === "Delete" || e.key === "Backspace") safe(command)("clear");
  else if (e.key.length === 1) begin(edit, e.key);
  else return;
  e.preventDefault();
};
grid.onpointerdown = (e) => {
  if (!sheet || e.button !== 0 || e.ctrlKey || e.target === edit) return;
  const cell = e.target.closest(".cell");
  if (!cell) return;
  const r = Number(cell.dataset.row),
    c = Number(cell.dataset.col);
  e.preventDefault();
  finish();
  grid.focus({ preventScroll: true });
  if (e.target.closest(".handle")) {
    if (e.detail === 2) {
      const ctx = document.createElement("canvas").getContext("2d");
      ctx.font = "500 13px -apple-system, sans-serif";
      let w = 60;
      for (let i = 0; i < sheet.rows.length; i++)
        w = Math.max(w, ctx.measureText(sheet.get(i, c).slice(0, 180)).width + 28);
      widths[c] = Math.ceil(Math.min(1100, w));
      layout();
      render();
      return;
    }
    resizing = { col: c, x: e.clientX, width: widths[c] };
  } else if (r < 0 && c < 0) command("all");
  else if (r < 0) {
    anchor = [0, c];
    select(sheet.rows.length - 1, c, true, false);
  } else if (c < 0) {
    anchor = [r, 0];
    select(r, sheet.columns - 1, true, false);
  } else {
    if (
      e.detail === 2 ||
      (e.timeStamp - (grid.lastClick?.time ?? -1000) < 410 && grid.lastClick?.r === r && grid.lastClick?.c === c)
    ) {
      select(r, c);
      begin(edit);
      grid.lastClick = null;
      return;
    }
    grid.lastClick = { time: e.timeStamp, r, c };
    select(r, c, e.shiftKey, false);
    dragging = true;
  }
  grid.setPointerCapture(e.pointerId);
};
grid.onpointermove = (e) => {
  if (resizing) {
    widths[resizing.col] = Math.min(1100, Math.max(55, resizing.width + (e.clientX - resizing.x) / scale));
    layout();
    schedule();
  } else if (dragging) {
    const el = document.elementFromPoint(e.clientX, e.clientY)?.closest(".cell");
    if (!el) return;
    const r = Number(el.dataset.row),
      c = Number(el.dataset.col);
    if (r >= 0 && c >= 0 && (r !== row || c !== col)) select(r, c, true, false);
  }
};
grid.onpointerup =
  grid.onpointercancel =
  grid.onlostpointercapture =
    () => {
      resizing = dragging = null;
    };
grid.oncontextmenu = (e) => {
  if (!sheet || e.target === edit) return;
  e.preventDefault();
  const cell = e.target.closest(".cell");
  if (!cell) return;
  finish();
  select(+cell.dataset.row, +cell.dataset.col, false, false);
  const menu = $("menu");
  menu.replaceChildren();
  for (const [action, title] of [
    ["insertRow", l("在上方插入行", "Insert row above")],
    ["insertColumn", l("在左侧插入列", "Insert column left")],
    ["removeRow", l("删除当前行", "Delete row")],
    ["removeColumn", l("删除当前列", "Delete column")],
  ]) {
    const b = document.createElement("button");
    b.textContent = title;
    b.onclick = safe(() => {
      menu.hidden = true;
      changeStructure(action);
    });
    menu.append(b);
  }
  menu.hidden = false;
  menu.style.left = clamp(e.clientX, innerWidth - menu.offsetWidth - 5) + "px";
  menu.style.top = clamp(e.clientY, innerHeight - menu.offsetHeight - 5) + "px";
};
document.addEventListener(
  "pointerdown",
  (e) => {
    if (!e.target.closest("#menu")) $("menu").hidden = true;
    send("csvFocus", {});
  },
  true,
);
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") $("menu").hidden = true;
});
grid.onscroll = () => {
  $("menu").hidden = true;
  schedule();
};
window.addEventListener("resize", schedule);

function el(tag, text) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  return node;
}
function group(...children) {
  const line = el("div");
  line.className = "group";
  line.append(...children);
  return line;
}
function btn(text, action, primary = false) {
  const b = el("button", text);
  b.onclick = safe(action);
  if (primary) b.className = "primary";
  return b;
}
function input(initial = "", hint = "", type = "text") {
  const field = el("input");
  field.type = type;
  field.value = initial;
  field.placeholder = hint;
  field.setAttribute("aria-label", hint);
  return field;
}
function checkbox(text, on) {
  const label = el("label"),
    field = input("", text, "checkbox");
  field.checked = on;
  label.append(field, text);
  return label;
}
function list(options, initial) {
  const field = el("select");
  for (const item of options) {
    const [key, title] = Array.isArray(item) ? item : [item, item];
    field.add(new Option(title, key, false, String(initial) === String(key)));
  }
  return field;
}
function show(title, wide = false) {
  finish();
  panel.querySelector("strong").textContent = title;
  panel.classList.toggle("wide", wide);
  body.replaceChildren();
  if (!panel.open) panel.showModal();
  if (sheet) report();
}
function close() {
  panel.close();
}
panel.querySelector("header button").onclick = close;
panel.onclose = () => {
  if (sheet) {
    grid.focus({ preventScroll: true });
    report();
  }
};
const note = (text) => el("small", text);
const columns = () => Array.from({ length: sheet.columns }, (_, i) => [i, sheet.name(i).slice(0, 50)]);
function status() {
  if (!sheet) return;
  $("rules").classList.toggle("active", sheet.projected || !!source.result);
  $("rules").textContent = sheet.projected
    ? "筛选 · " + (sheet.rows.length - +sheet.header) + " 行"
    : "排序与筛选";
  $("format").textContent = source.binary ? source.format.toUpperCase() : source.encoding || "UTF-8";
  $("warning").textContent = source.info.journalError
    ? "草稿写入失败 · " + source.info.journalError
    : source.partial
      ? "末条未写完 · 只读"
      : source.external
        ? "源文件已变化 · 请另存副本"
        : source.uncertain
          ? "请确认编码"
          : source.book?.warning ||
            (sheet.readonly
              ? "只读"
              : source.paged
                ? snapshot
                  ? source.info.draft
                    ? "本地草稿已保存 · ⌘S 写回"
                    : "本地修改 · ⌘S 写回"
                  : "分页编辑"
                : "");
  $("original").hidden = !source.result;
  $("pages").hidden = !source.partitioned;
  $("undo").disabled = !sheet.undoStack.length && !source.batchUndo;
  $("redo").disabled = !sheet.redoStack.length && !source.batchRedo;
  if (source.partitioned) {
    const { pages, done, bytes, size, rows } = source.info;
    if (document.activeElement !== $("page")) $("page").value = source.page + 1;
    $("page").max = pages;
    $("previous").disabled = source.page <= 0;
    $("next").disabled = source.page + 1 >= pages;
    $("index").textContent =
      "/ " +
      pages +
      " 页 · " +
      (done ? rows.toLocaleString() + " 行" : "索引 " + Math.floor((100 * bytes) / size) + "%") +
      (source.result ? " · 查询结果" : "");
  }
  const locked = sheet.projected || sheet.readonly || !!sheet.model.fixed;
  $("addRow").hidden = $("addColumn").hidden = locked;
  $("book").hidden = !source.book;
  $("sheets").replaceChildren(
    ...(source.book?.names ?? []).map((name, i) => {
      const b = btn(name, () => go(i));
      b.setAttribute("aria-pressed", String(i === source.page));
      return b;
    }),
  );
}
function loadModel(m) {
  const opts = source.result ? {} : source.prefs;
  sheet = new TableView(
    m,
    { header: !source.book, ...opts },
    source.readonly || source.uncertain || source.external,
  );
  frozen = opts.frozen ?? (source.book ? 0 : 1);
  fixedCols = opts.fixedCols ?? 0;
  statsCache.clear();
  grid.scrollTop = grid.scrollLeft = 0;
  $("error").hidden = true;
  measure();
  layout();
  select(0, 0);
  report();
  status();
}
async function go(i) {
  if (busy || blocked) return;
  finish();
  if (!Number.isInteger(i) || i < 0 || i >= (source.book?.names.length ?? source.info.pages)) return status();
  const prev = source;
  busy = true;
  try {
    if (prev.paged && !prev.result && prev.journal[prev.page]?.length > 16384) {
      const page = prev.page,
        old = prev.journal[page];
      const staged = await prev.request("stage", { text: old });
      if (source !== prev || prev.journal[page] !== old || blocked) return;
      prev.journal[page] = staged.text;
      snapshot = prev.snapshot();
      send("contentChanged", { text: snapshot });
    }
    const m = await prev.load(i);
    if (source === prev) loadModel(m);
  } finally {
    busy = false;
  }
}
$("previous").onclick = safe(() => go(source.page - 1));
$("next").onclick = safe(() => go(source.page + 1));
$("page").onchange = safe(() => go(+$("page").value - 1));
$("page").onfocus = $("page").onblur = () => setTimeout(report);
$("reload").onclick = safe(() => source.request("reload", { encoding: source.encoding }));
function importOptions() {
  show(source.binary ? "文件信息" : "读取设置");
  body.append(note(source.name ?? source.format));
  if (source.binary) {
    body.append(note(source.book?.warning || "按工作表或分页读取"));
    return;
  }
  const encoding = list(
    ["UTF-8", "UTF-16 LE", "UTF-16 BE", "GBK", "GB18030", "Big5", "Shift-JIS", "Windows-1252"],
    source.encoding,
  );
  body.append(group("编码", encoding));
  const { delimiter, widths } = source.options;
  const symbols = [
    ["auto", "自动识别"],
    [",", "逗号"],
    ["\t", "制表符"],
    [";", "分号"],
    [" ", "空格"],
    ["|", "竖线"],
    ["custom", "自定义"],
  ];
  if (source.format === "txt") symbols.push(["fixed", "固定列宽"]);
  const sep = list(
    symbols,
    widths ? "fixed" : delimiter && !symbols.some(([s]) => s === delimiter) ? "custom" : delimiter,
  );
  const custom = input(widths?.join(",") ?? delimiter ?? "", "分隔符");
  const refresh = () => {
    custom.hidden = !["custom", "fixed"].includes(sep.value);
    custom.placeholder = sep.value === "fixed" ? "列宽，如 8,12,4" : "单个字符";
  };
  if (source.delimited) body.append(group("分列", sep, custom));
  sep.onchange = refresh;
  refresh();
  const sample = sheet
    ? Array.from({ length: Math.min(4, sheet.rows.length) }, (_, r) =>
        Array.from({ length: Math.min(sheet.columns, 8) }, (_, c) => raw(r, c))
          .join("   ")
          .slice(0, 140),
      ).join("\n")
    : "";
  const preview = note(sample);
  encoding.onchange = safe(async () => {
    const chosen = encoding.value;
    preview.textContent = "";
    $("message")?.remove();
    const reply = await source.request("preview", { encoding: chosen });
    if (encoding.value === chosen) preview.textContent = reply.sample;
  });
  body.append(preview, note("切换编码会重新读取原件。请核对预览中的文字后再编辑。"));
  body.append(
    group(
      btn(
        "应用",
        async () => {
          if (snapshot !== source.text) await source.request("checkClean");
          const options = {};
          if (sep.value === "fixed") {
            options.widths = custom.value.split(/[,，]/).map(Number);
            if (options.widths.some((w) => !Number.isInteger(w) || w < 1 || w > 32768))
              throw Error("请输入正整数列宽");
          } else if (sep.value !== "auto") {
            options.delimiter = sep.value === "custom" ? custom.value : sep.value;
            if (options.delimiter.length !== 1 || /["\r\n]/.test(options.delimiter))
              throw Error("分隔符应为一个字符");
          }
          source.prefs.options = options;
          await source.request("prefs", { value: JSON.stringify(source.prefs) });
          await source.request("encoding", { encoding: encoding.value });
          close();
        },
        true,
      ),
    ),
  );
}
$("format").onclick = safe(importOptions);
button("appearance", "显示", () => {
  show("显示与冻结");
  const rows = input(frozen, "冻结行数", "number"),
    cols = input(fixedCols, "冻结列数", "number");
  const p = source.prefs;
  const notation = list(
    [
      ["raw", "原值"],
      ["fixed", "小数"],
      ["scientific", "科学计数法"],
    ],
    p.notation,
  );
  const digits = input(p.precision ?? 2, "小数位", "number");
  const color = list(
    [
      ["off", "无"],
      ["heat", "按列显示色阶"],
      ["outlier", "超出 3 倍标准差"],
      ["limit", "大于阈值"],
    ],
    p.color,
  );
  const limit = input(p.threshold ?? 0, "阈值", "number");
  color.onchange = () => (limit.hidden = color.value !== "limit");
  color.onchange();
  body.append(
    group("冻结", rows, "行", cols, "列"),
    group("数值", notation, digits, "位"),
    group("条件格式", color, limit),
    note("显示设置不改变原值。色阶与异常值按当前视图的各列计算。"),
    group(
      btn(
        "应用",
        () => {
          frozen = clamp(Math.trunc(+rows.value), Math.max(0, Math.floor(grid.clientHeight / height) - 2));
          fixedCols = clamp(Math.trunc(+cols.value), sheet.columns);
          while (fixedCols && edges[fixedCols] > grid.clientWidth - 50) fixedCols--;
          Object.assign(p, {
            frozen,
            fixedCols,
            notation: notation.value,
            precision: clamp(Math.trunc(+digits.value), 15),
            color: color.value,
            threshold: +limit.value,
          });
          savePrefs();
          layout();
          render();
          close();
        },
        true,
      ),
    ),
  );
});
button("rules", "排序与筛选", () => {
  show("排序与筛选", true);
  const header = checkbox("首行为字段名", sheet.header);
  header.firstChild.disabled = !!sheet.model.synthetic;
  const sorts = el("div"),
    filters = el("div");
  const fields = columns();
  function add(target, rule = { c: col }) {
    const sort = target === sorts;
    const column = list(fields, rule.c);
    const op = sort
      ? list(
          [
            ["asc", "升序"],
            ["desc", "降序"],
          ],
          rule.desc ? "desc" : "asc",
        )
      : list([["has", "包含"], ["!", "不包含"], "=", "!=", ">", ">=", "<", "<="], rule.op);
    const query = input(rule.x, "筛选值");
    const line = group(
      column,
      op,
      ...(sort ? [] : [query]),
      btn("移除", () => line.remove()),
    );
    line.style.marginBottom = "6px";
    line.rule = () =>
      sort ? { c: +column.value, desc: op.value === "desc" } : { c: +column.value, op: op.value, x: query.value };
    target.append(line);
  }
  sheet.sort.forEach((rule) => add(sorts, rule));
  sheet.filters.forEach((rule) => add(filters, rule));
  const apply = async (clear, all = false) => {
    const collect = (node) => (clear ? [] : Array.from(node.children, (n) => n.rule()));
    const rules = { header: header.firstChild.checked, sort: collect(sorts), filters: collect(filters) };
    if (all) return scan("filter", rules);
    Object.assign(source.prefs, rules);
    savePrefs();
    close();
    if (source.paged && source.page > 0 && rules.header !== sheet.header) await go(source.page);
    else loadModel(sheet.model);
  };
  body.append(
    group(header),
    group(btn("＋ 排序条件", () => add(sorts))),
    sorts,
    group(btn("＋ 筛选条件", () => add(filters))),
    filters,
    note("多个筛选条件需同时满足。保存保留原序和隐藏行，导出当前视图可得到排序后的结果。"),
    group(
      btn("重置", () => apply(true)),
      btn(source.partitioned ? "应用到本页" : "应用", () => apply(false), true),
      ...(source.partitioned ? [btn("查询全表", () => apply(false, true), true)] : []),
    ),
  );
});
function openFind() {
  show("查找与替换");
  const find = input("", "查找"),
    replacement = input("", "替换为");
  const scope = checkbox("包括被筛选隐藏的记录", false),
    info = note("");
  let result,
    cursor = 0;
  const preview = () => {
    result = sheet.search(find.value, replacement.value, scope.firstChild.checked);
    const { changes, hidden } = result;
    cursor = 0;
    info.textContent =
      (source.partitioned ? "本页 · " : "") +
      changes.length +
      " 个单元格，涉及隐藏行 " +
      hidden +
      "\n" +
      changes
        .slice(0, 4)
        .map(([r, c, s, old]) => columnName(c) + (r + 1) + "   " + old.slice(0, 50) + "  →  " + s.slice(0, 50))
        .join("\n");
    replace.disabled = !changes.length || sheet.readonly;
  };
  const next = btn("下一处", () => {
    const ids = new Set(sheet.rows);
    const visible = result.changes.filter(([r]) => ids.has(r));
    if (visible.length) {
      const [r, c] = visible[cursor++ % visible.length];
      select(sheet.rows.indexOf(r), c);
    }
  });
  const replace = btn(
    "全部替换",
    () => {
      sheet.patch(result.changes);
      changed();
      close();
    },
    true,
  );
  body.append(find, replacement, group(scope), info, group(next, replace));
  if (source.partitioned && !source.result)
    body.append(
      group(
        btn("查找全文件", () =>
          scan("search", sheet.settings(), {
            needle: find.value,
            replacement: replacement.value,
            all: scope.firstChild.checked,
          }),
        ),
      ),
    );
  find.oninput = replacement.oninput = scope.firstChild.onchange = preview;
  preview();
  find.focus();
}
button("find", "查找替换", openFind);
button("stats", "统计", () => {
  show("选区统计");
  const method = list([
      ["rank", "最近秩"],
      ["linear", "线性插值"],
    ]),
    info = note("");
  const box = range();
  const update = () => {
    const s = statistics(sheet.values(box), method.value);
    info.textContent =
      "选区 " +
      columnName(box.left) +
      (box.top + 1) +
      " – " +
      columnName(box.right) +
      (box.bottom + 1) +
      "    n = " +
      s.count +
      (s.count
        ? "\n合计 " +
          pretty(s.sum) +
          "    平均 " +
          pretty(s.mean) +
          "\n最小 " +
          pretty(s.min) +
          "    最大 " +
          pretty(s.max) +
          "\n总体标准差 " +
          pretty(s.popSD) +
          "    样本标准差 " +
          pretty(s.sampleSD) +
          "\nP95  " +
          pretty(s.p95) +
          "    P99  " +
          pretty(s.p99)
        : "");
  };
  body.append(group("分位数", method), info);
  method.onchange = update;
  update();
  if (source.partitioned)
    body.append(
      btn("按当前筛选统计全文件 · " + sheet.name(col), () =>
        scan("stats", sheet.settings(), { c: col, method: method.value }),
      ),
    );
});
button("book", "工作簿", () => {
  show("工作簿", true);
  const book = source.book,
    m = sheet.model;
  if (!sheet.projected && !sheet.readonly && source.format === "xlsx") {
    body.append(
      group(
        ...[
          ["b", "粗体"],
          ["i", "斜体"],
          ["merge", "合并 / 取消合并"],
        ].map(([action, label]) =>
          btn(label, () => {
            m.decorate(range(), action);
            changed();
            close();
          }),
        ),
      ),
    );
  }
  for (const entry of m.rows[0]?.addedCharts ?? []) {
    const canvas = el("canvas");
    try {
      plot(canvas, new TableView(m), entry.box, entry.options);
      body.append(canvas);
    } catch (e) {
      body.append(note(e.message));
    }
  }
  for (const chart of book.charts) {
    const preview = el("canvas");
    try {
      const s = new TableView(book.chartData(chart));
      const box = { top: 0, left: 0, right: s.columns - 1, bottom: s.rows.length - 1 };
      plot(preview, s, box, {
        kind: chart.kind,
        title: m.rows[0].titles?.[chart.path] ?? chart.title ?? "",
        header: true,
        xLabel: "",
        yLabel: "",
      });
      body.append(preview);
    } catch (e) {
      body.append(note(e.message));
    }
    const title = input(m.rows[0].titles?.[chart.path] ?? chart.title ?? "", "图表标题");
    body.append(note(chart.kind + " · " + chart.series.map((x) => x.join(" / ")).join("\n")));
    if (chart.title != null && !sheet.readonly)
      body.append(
        group(
          title,
          btn("更新标题", () => {
            m.replace(0, 1, [{ ...m.rows[0], titles: { ...m.rows[0].titles, [chart.path]: title.value } }]);
            changed();
            close();
          }),
        ),
      );
  }
  body.append(
    note(book.warning || "在单元格内输入 = 开始计算。#NAME? 表示不支持的函数，#CYCLE! 表示循环引用。"),
    note("数据副本只保留单元格显示值，不保留宏、公式、格式、图表与其他对象。"),
    btn("另存为 XLSX 数据副本", () => exportData({ ext: "xlsx", binary: book.convert() })),
  );
});
async function exportData(data) {
  const result = await source.request("export", data);
  if (!result.cancelled) {
    close();
    notice("导出完成");
  }
}
button("export", "导出", () => {
  show("独立导出");
  const box = range();
  body.append(
    note("当前视图按显示顺序导出为 UTF-8 CSV，隐藏记录不会写入。原件保持不变。"),
    group(
      btn(
        source.partitioned ? "导出本页视图" : "导出当前视图",
        () => exportData({ ext: "csv", text: sheet.toCSV() }),
        true,
      ),
      btn("复制选区为 Markdown", () => {
        send("csvCopy", { text: sheet.markdown(box) });
        close();
      }),
    ),
  );
  if (!source.binary && !source.paged)
    body.append(btn("原序另存为 UTF-8", () => exportData({ ext: source.format, text: snapshot })));
  if (source.paged && !source.result)
    body.append(btn("另存完整原序副本", () => exportData({ ext: source.format, snapshot: snapshot || "{}" })));
  if (source.paged && !source.result && source.encoding !== "UTF-8")
    body.append(
      btn("完整原序 UTF-8 副本", () => exportData({ ext: source.format, snapshot: snapshot || "{}", utf8: true })),
    );
  if (source.result) body.append(btn("导出全部查询结果", () => exportData({ ext: "csv", query: true })));
  else if (source.partitioned) body.append(btn("筛选排序后导出全文件", () => scan("export", sheet.settings())));
});

Bridge.onMessage("editor.setContent", async (p) => {
  clearInterval(timer);
  session = p.session;
  editing = dragging = resizing = null;
  sheet = null;
  busy = blocked = false;
  snapshot = p.text;
  edit.hidden = true;
  const request = async (op, data = {}) => {
    const result = await Bridge.request("editor.tableRequest", { session: p.session, op, ...data }, 3600000);
    if (session !== p.session) throw Error("已切换文档");
    if (result.error) throw Error(result.error);
    return result;
  };
  source = new TableSource(p, request);
  try {
    const model = await source.init();
    if (session !== p.session) return;
    scale = p.scale || 1;
    loadModel(model);
    if (source.uncertain) importOptions();
    if (p.format) {
      let polling = false;
      timer = setInterval(
        async () => {
          if (polling || busy || blocked || document.hidden) return;
          polling = true;
          try {
            await source.poll();
            if (session === p.session) {
              if (source.partial || source.external) {
                sheet.readonly = true;
                value.readOnly = true;
              }
              status();
            }
          } catch (e) {
            if (session === p.session) {
              clearInterval(timer);
              problem(e);
            }
          } finally {
            polling = false;
          }
        },
        source.paged ? 700 : 3500,
      );
    }
  } catch (e) {
    if (session !== p.session) return;
    sheet = null;
    send("csvState", { rows: 0, columns: 0, editing: false });
    for (const target of [$("cornerCells"), headerCells, $("numberCells"), cells]) target.replaceChildren();
    $("error").hidden = false;
    $("error").textContent =
      e.message === "unterminated"
        ? l("无法读取 CSV，请检查未闭合的引号。", "Could not read CSV. Check for an unmatched quote.")
        : e.message;
    $("format").textContent = "读取设置";
  }
});
function progress(text, abort) {
  $("progress").hidden = !text;
  $("progress").firstElementChild.textContent = text;
  $("progress").lastElementChild.onclick = safe(abort);
}
Bridge.onMessage("editor.csvZoom", (p) => zoom(p.scale, p.point));
Bridge.onMessage(
  "editor.csvCommand",
  safe((p) => {
    if (p.action === "progress") {
      blocked = true;
      progress("正在保存 " + Math.round(+p.text * 100) + "%", () => source.request("cancel"));
    } else if (p.action === "saved") {
      blocked = false;
      progress("");
    } else command(p.action, p.text);
  }),
);
Bridge.onMessage("editor.setTheme", (p) => document.documentElement.classList.toggle("dark", p.theme === "dark"));
Bridge.onMessage("editor.getContent", (_, id) => {
  command("commit");
  Bridge.respond(id, { session, text: snapshot });
});
Bridge.notify("editor.ready", {});

async function batchUndo(redo) {
  const previous = redo ? source.batchRedo : source.batchUndo;
  if (!previous || source.result) return;
  if (redo) {
    source.batchUndo = source.journal;
    source.batchRedo = null;
  } else {
    source.batchRedo = source.journal;
    source.batchUndo = null;
  }
  source.journal = previous;
  snapshot = source.snapshot();
  send("contentChanged", { text: snapshot });
  await go(source.page);
}
$("original").onclick = safe(async () => {
  source.result = null;
  source.info = source.originalInfo;
  await go(0);
});
async function scan(operation, rules, options = {}) {
  if (source.result) throw Error("请先返回原表，再执行全文件查询");
  if (!source.info.done) throw Error("请等待文件索引完成");
  if (operation === "search" && !options.needle) throw Error("请输入查找文字");
  if (busy) return;
  const origin = source;
  const count = origin.info.pages;
  const query = (action, data = {}) => origin.request("query", { action, ...data });
  const updating = operation === "search";
  const stats = operation === "stats";
  const staged = { ...origin.journal };
  const examples = [];
  let total = 0,
    hidden = 0,
    n = 0,
    mean = 0,
    m2 = 0,
    sum = 0,
    max = -Infinity,
    min = Infinity,
    names;
  cancel = false;
  busy = true;
  close();
  const abort = () => {
    cancel = true;
    query("cancel").catch(() => {});
  };
  const check = () => {
    if (cancel || origin !== source) throw Error("操作已取消");
  };
  try {
    for (let i = 0; i < count; i++) {
      check();
      progress("全文件 · " + (i + 1) + " / " + count + " 页", abort);
      const model = await origin.read(i, origin.journal, rules.header);
      const view = new TableView(
        model,
        { ...rules, sort: [] },
        origin.readonly || origin.uncertain || origin.external,
      );
      if (!i) {
        names = Array.from({ length: view.columns }, (_, c) => (view.header ? view.get(0, c) : columnName(c)));
        if (!updating) await query("start", { sort: rules.sort, numeric: stats, names: view.header ? names : [] });
      } else if (
        origin.json &&
        (model.keys.length !== names.length || model.keys.some((k, j) => names[j] !== k))
      ) {
        throw Error("跨页 JSON 字段不一致，请先统一字段");
      }
      if (updating) {
        const result = view.search(options.needle, options.replacement, options.all);
        hidden += result.hidden;
        total += result.changes.length;
        for (const [r, c, s, before] of result.changes.slice(0, Math.max(0, 4 - examples.length)))
          examples.push(
            "第 " +
              (i + 1) +
              " 页 " +
              columnName(c) +
              (r + 1) +
              "   " +
              before.slice(0, 60) +
              "  →  " +
              s.slice(0, 60),
          );
        if (result.changes.length && !view.readonly) {
          view.patch(result.changes);
          staged[i] = (await origin.request("stage", { text: model.text() })).text;
        }
      } else {
        const output = [];
        for (let r = +view.header; r < view.rows.length; r++) {
          if (stats) {
            const v = view.get(r, options.c);
            if (!numeric(v)) continue;
            const x = +v;
            sum += x;
            n++;
            const d = x - mean;
            mean += d / n;
            m2 += d * (x - mean);
            min = Math.min(min, x);
            max = Math.max(max, x);
            output.push(x);
          } else {
            const row = Array.from({ length: view.columns }, (_, c) => view.get(r, c));
            output.push([
              row,
              rules.sort.map((rule) => {
                const v = row[rule.c] ?? "";
                return numeric(v) && v.length <= 15 ? +v : v;
              }),
            ]);
          }
        }
        if (output.length) await query("add", { rows: JSON.stringify(output) });
      }
      check();
    }
    if (updating) {
      show("全文件查找结果");
      body.append(note(total + " 个单元格，涉及隐藏行 " + hidden + "\n" + examples.join("\n")));
      if (total && !origin.readonly && !origin.uncertain && !origin.external)
        body.append(
          btn(
            "确认替换 · 可一次撤销",
            async () => {
              origin.batchUndo = origin.journal;
              origin.batchRedo = null;
              origin.journal = staged;
              snapshot = origin.snapshot();
              send("contentChanged", { text: snapshot });
              close();
              await go(origin.page);
            },
            true,
          ),
        );
      return;
    }
    progress(stats ? "正在计算分位数" : "正在整理查询结果", abort);
    const result = await query("finish");
    check();
    if (stats) {
      const q = n ? await query("percentiles", { method: options.method }) : {};
      check();
      show("全文件统计 · " + sheet.name(options.c));
      body.append(
        note(
          "按当前筛选 · n = " +
            n +
            (n
              ? "\n合计 " +
                pretty(sum) +
                "    平均 " +
                pretty(mean) +
                "\n最小 " +
                pretty(min) +
                "    最大 " +
                pretty(max) +
                "\n总体标准差 " +
                pretty(Math.sqrt(m2 / n)) +
                "    样本标准差 " +
                pretty(n > 1 ? Math.sqrt(m2 / (n - 1)) : null) +
                "\n" +
                (options.method === "rank" ? "最近秩" : "线性插值") +
                "    P95  " +
                pretty(q.p95) +
                "    P99  " +
                pretty(q.p99)
              : ""),
        ),
      );
    } else if (operation === "export") {
      progress("正在导出 " + result.rows.toLocaleString() + " 行", abort);
      await exportData({ ext: "csv", query: true });
    } else {
      origin.originalInfo = origin.info;
      origin.result = names;
      origin.info = { ...result, done: true };
      origin.resultRules = rules;
      loadModel(await origin.load(0));
    }
  } finally {
    busy = false;
    progress("");
  }
}

button("chart", "图表与报告", async () => {
  show("图表与报告", true);
  const origin = source;
  const box = range(),
    canvas = el("canvas");
  const kind = list(
    [
      ["line", "折线图"],
      ["bar", "柱状图"],
      ["scatter", "散点图"],
      ["table", "Markdown 表格"],
    ],
    box.left === box.right ? "table" : "line",
  );
  const title = input(source.name?.replace(/\.[^.]+$/, "") ?? "", "标题");
  const header = checkbox("选区首行为字段名", sheet.header && box.top === 0);
  const x = input(sheet.header ? sheet.get(0, box.left) : "", "横轴与单位");
  const y = input(sheet.header ? sheet.get(0, box.left + 1) : "", "纵轴与单位");
  const hint = note("");
  const params = () => ({
    kind: kind.value,
    title: title.value,
    xLabel: x.value,
    yLabel: y.value,
    header: header.firstChild.checked,
  });
  const fields = (s, b) => Array.from({ length: b.right - b.left + 1 }, (_, j) => s.name(b.left + j));
  const current = () => ({
    box,
    fields: fields(sheet, box),
    sheet: origin.book?.names[origin.page],
    page: origin.page,
    options: origin.options,
    view: sheet.settings(),
    chart: params(),
    timestamp: new Date().toISOString(),
  });
  const draw = (s, b, o) => {
    canvas.hidden = o.kind === "table";
    hint.textContent = "";
    if (o.kind === "table") {
      const md = s.markdown(b);
      hint.textContent = md.slice(0, 480) + (md.length > 480 ? "…" : "");
      return { markdown: md };
    }
    plot(canvas, s, b, o);
    return { png: canvas.toDataURL("image/png").split(",")[1] };
  };
  const update = () => {
    try {
      draw(sheet, box, params());
    } catch (e) {
      canvas.hidden = true;
      hint.textContent = e.message;
    }
  };
  const insert = async (config, id) => {
    if (origin !== source) throw Error("数据源已切换");
    if (source.result) throw Error("请从源表选区插入可更新的快照");
    if (source.uncertain || source.external) throw Error("请先确认编码并刷新数据源");
    const page = config.sheet ? origin.book?.names.indexOf(config.sheet) : config.page;
    if (page == null || page < 0 || page >= (origin.book?.names.length ?? origin.info.pages))
      throw Error("原工作表或数据页不存在");
    if (JSON.stringify(config.options) !== JSON.stringify(origin.options)) throw Error("请先恢复原分列设置");
    const m = page === source.page ? sheet.model : await origin.read(page, origin.journal, config.view.header);
    const s = new TableView(m, config.view, true);
    const b = config.box;
    if (
      b.bottom >= s.rows.length ||
      b.right >= s.columns ||
      JSON.stringify(fields(s, b)) !== JSON.stringify(config.fields)
    )
      throw Error("字段或范围发生变化，保留原快照");
    const output = draw(s, b, config.chart);
    const result = await origin.request("report", {
      id,
      configuration: JSON.stringify({ ...config, timestamp: new Date().toISOString() }),
      ...output,
    });
    if (!result.cancelled) {
      close();
      notice(id ? "报告快照已更新" : "已插入报告文末");
    }
  };
  for (const node of [kind, title, header, x, y]) node.oninput = update;
  const desc = note(
    "选区 " +
      columnName(box.left) +
      (box.top + 1) +
      " – " +
      columnName(box.right) +
      (box.bottom + 1) +
      (source.partitioned ? " · 仅当前页" : "") +
      "。首列作横轴，其他列各为一条序列。",
  );
  body.append(desc, group(kind, title, header), group(x, y), canvas, hint);
  const actions = group(
    btn("复制 Markdown", () => {
      send("csvCopy", { text: sheet.markdown(box) });
      close();
    }),
  );
  if (source.format === "xlsx" && !sheet.readonly && !sheet.projected) {
    const m = sheet.model;
    actions.append(
      btn("插入工作表", () => {
        const options = params();
        if (options.kind === "table") throw Error("请选择图表类型");
        draw(sheet, box, options);
        const addedCharts = [...(m.rows[0].addedCharts ?? []), { box, options }];
        m.replace(0, 1, [{ ...m.rows[0], addedCharts }]);
        changed();
        close();
      }),
    );
  }
  if (!source.result) actions.append(btn("插入报告…", () => insert(current()), true));
  body.append(actions);
  update();
  const result = await origin.request("reports");
  if (origin !== source || !body.contains(hint)) return;
  for (const item of result.entries || []) {
    let config;
    try {
      config = JSON.parse(item.configuration);
    } catch {
      continue;
    }
    if (!config?.chart || !config.box) continue;
    body.append(
      group(
        note(
          item.report +
            " · " +
            config.chart.title +
            " · " +
            config.chart.kind +
            "\n" +
            item.date +
            (item.missing ? " · 数据源失联" : item.changed ? " · 数据源已变化" : ""),
        ),
        btn(item.missing ? "重新关联" : "刷新此快照", () => insert(config, item.id)),
      ),
    );
  }
});
