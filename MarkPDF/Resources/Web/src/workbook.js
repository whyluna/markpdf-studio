import * as XLSX from "@e965/xlsx";
import { unzipSync, zipSync, strFromU8, strToU8 } from "fflate";
import { matrix, numeric } from "./table-model.js";
import { attachChart } from "./xlsx-chart.js";
import { calculator } from "./formulas.js";

const { encode_cell: addr, decode_cell: decode, decode_range: range, encode_range: rect } = XLSX.utils;
const cells = (node, name) => Array.from(node?.getElementsByTagNameNS("*", name) ?? []);
const first = (node, name) => cells(node, name)[0];
const xml = (node) => strToU8(new XMLSerializer().serializeToString(node));
function readXML(data) {
  const text = strFromU8(data);
  if (/<!DOCTYPE/i.test(text)) throw Error("不支持此 XML 声明");
  const doc = new DOMParser().parseFromString(text, "application/xml");
  if (first(doc, "parsererror")) throw Error("工作簿 XML 解析失败");
  return doc;
}
function child(parent, tag, value) {
  const n = parent.ownerDocument.createElementNS(parent.namespaceURI, tag);
  parent.appendChild(n);
  if (value !== undefined) n.textContent = value;
  return n;
}
function base64(bytes) {
  bytes = new Uint8Array(bytes);
  let s = "";
  for (let i = 0; i < bytes.length; i += 32768) s += String.fromCharCode(...bytes.subarray(i, i + 32768));
  return btoa(s);
}
const read = (data) =>
  XLSX.read(data, {
    type: "array",
    cellFormula: true,
    cellStyles: true,
    cellNF: true,
    bookVBA: false,
    cellHTML: false,
    sheetStubs: true,
  });
const asText = (cell) =>
  cell?.f ? "=" + cell.f : cell?.t === "b" ? (cell.v ? "TRUE" : "FALSE") : String(cell?.v ?? "");
function cellType(s) {
  if (s.startsWith("=")) return "f";
  if (numeric(s) && !/^[-+]?0\d/.test(s) && s.replace(/\D/g, "").length <= 15) return "n";
  if (/^(TRUE|FALSE)$/.test(s)) return "b";
  return "s";
}
function editXLSX(doc, patches, styles, merges) {
  const data = first(doc, "sheetData");
  const rows = new Map(cells(data, "row").map((row) => [+row.getAttribute("r"), row]));
  for (const [r, c, s, style] of patches) {
    const ref = addr({ r, c });
    let row = rows.get(r + 1);
    if (!row) {
      row = child(data, "row");
      row.setAttribute("r", r + 1);
      const after = Array.from(rows.keys())
        .filter((i) => i > r + 1)
        .sort((a, b) => a - b)[0];
      if (after) data.insertBefore(row, rows.get(after));
      rows.set(r + 1, row);
    }
    let cell = cells(row, "c").find((x) => x.getAttribute("r") === ref);
    if (!cell) {
      const next = cells(row, "c").find((x) => decode(x.getAttribute("r")).c > c);
      cell = child(row, "c");
      cell.setAttribute("r", ref);
      if (next) row.insertBefore(cell, next);
    }
    if (style) {
      const xfs = first(styles, "cellXfs"),
        fonts = first(styles, "fonts");
      const xf = cells(xfs, "xf")[+(cell.getAttribute("s") || 0)].cloneNode(true);
      const font = cells(fonts, "font")[+xf.getAttribute("fontId")].cloneNode(true);
      for (const key of ["b", "i"])
        if (style[key] != null) {
          first(font, key)?.remove();
          if (style[key]) child(font, key);
        }
      const add = (parent, el) => {
        const existing = Array.from(parent.children).findIndex((x) => x.isEqualNode(el));
        if (existing !== -1) return existing;
        parent.appendChild(el);
        parent.setAttribute("count", parent.children.length);
        return parent.children.length - 1;
      };
      xf.setAttribute("fontId", add(fonts, font));
      xf.setAttribute("applyFont", "1");
      cell.setAttribute("s", add(xfs, xf));
    }
    if (s === undefined) continue;
    for (const tag of ["v", "f", "is"]) first(cell, tag)?.remove();
    cell.removeAttribute("t");
    const type = cellType(s);
    if (type === "f") child(cell, "f", s.slice(1));
    else if (type === "s") {
      cell.setAttribute("t", "inlineStr");
      const t = child(child(cell, "is"), "t", s);
      t.setAttributeNS("http://www.w3.org/XML/1998/namespace", "xml:space", "preserve");
    } else {
      cell.setAttribute("t", type);
      child(cell, "v", type === "b" ? (s === "TRUE" ? "1" : "0") : s);
    }
  }
  if (merges) {
    let node = first(doc, "mergeCells");
    if (!node) {
      node = child(data.parentNode, "mergeCells");
      const next = Array.from(data.parentNode.children).find((x) =>
        /^(phoneticPr|conditionalFormatting|dataValidations|hyperlinks|printOptions|pageMargins|pageSetup|headerFooter|drawing|extLst)$/.test(
          x.localName,
        ),
      );
      if (next) data.parentNode.insertBefore(node, next);
    }
    node.replaceChildren();
    node.setAttribute("count", merges.length);
    for (const m of merges) child(node, "mergeCell").setAttribute("ref", rect(m));
    if (!merges.length) node.remove();
  }
  // Any formula can depend on a changed sheet. Never retain stale results.
  for (const f of cells(doc, "f")) first(f.parentNode, "v")?.remove();
}
function editODS(table, patches) {
  const rows = cells(table, "table-row");
  for (const [r, c, s] of patches) {
    const row = rows[r];
    const cell = cells(row, "table-cell")[c];
    if (!cell || s.startsWith("=")) throw Error("仅支持直接编辑现有 ODS 数据单元格");
    cell.replaceChildren();
    for (const a of [...cell.attributes]) if (a.name.includes("value")) cell.removeAttributeNode(a);
    const ns = table.lookupNamespaceURI("office");
    const type = cellType(s);
    cell.setAttributeNS(ns, "office:value-type", type === "n" ? "float" : type === "b" ? "boolean" : "string");
    if (type === "n") cell.setAttributeNS(ns, "office:value", s);
    if (type === "b") cell.setAttributeNS(ns, "office:boolean-value", s.toLowerCase());
    const p = cell.ownerDocument.createElementNS(table.lookupNamespaceURI("text"), "text:p");
    p.textContent = s;
    cell.appendChild(p);
  }
}

export function openBook(source, format) {
  const raw = Uint8Array.from(atob(source), (x) => x.charCodeAt(0));
  const ods = format === "ods";
  let parts,
    warning = "",
    paths = [],
    styles,
    charts = [];
  if (format === "xls" || format === "xlsm") warning = "旧版或含宏工作簿，仅查看。不会运行宏。";
  if (raw[0] === 80 && raw[1] === 75) {
    let total = 0;
    parts = unzipSync(raw, {
      filter(part) {
        total += part.originalSize;
        if (total > 256 * 1024 * 1024) throw Error("解压后的工作簿过大");
        return true;
      },
    });
    if (
      Object.keys(parts).some((k) =>
        /vba|macro|pivot|connections|externallinks|embeddings|signature|calcchain|activeX|ctrlProps|slicer|customXML|^xl\/tables\/|\.bin$/i.test(
          k,
        ),
      )
    )
      warning = "含宏、外部引用或复杂对象，已保护原件";
  } else warning = "旧版工作簿，仅查看";
  const book = read(raw),
    names = book.SheetNames;
  if (!names.length) throw Error("没有可见工作表");
  if (parts && !warning) {
    if (ods) {
      const text = strFromU8(parts["content.xml"]);
      if (
        /(?:table:(?:formula|number-(?:columns|rows)-repeated|covered-table-cell|protected)|draw:|office:scripts|<text:(?:span|s\b|tab|line-break))/.test(
          text,
        )
      )
        warning = "含重复区域、公式或复杂样式，已保护 ODS 原件";
    } else {
      const wb = readXML(parts["xl/workbook.xml"]);
      const rels = cells(readXML(parts["xl/_rels/workbook.xml.rels"]), "Relationship");
      paths = cells(wb, "sheet").map((node) => {
        const path =
          rels.find((x) => x.getAttribute("Id") === node.getAttribute("r:id"))?.getAttribute("Target") ?? "";
        return path.startsWith("/") ? path.slice(1) : "xl/" + path;
      });
      if (parts["xl/styles.xml"]) styles = readXML(parts["xl/styles.xml"]);
      if (
        first(wb, "workbookProtection")?.attributes.length ||
        paths.length !== names.length ||
        paths.some(
          (path) =>
            !parts[path] ||
            !/xl\/worksheets\//.test(path) ||
            /<(?:\w+:)?(?:sheetProtection|extLst|oleObjects|controls)\b|<f\b[^>]*\bt="(?:array|shared|dataTable)"/.test(
              strFromU8(parts[path]),
            ),
        )
      )
        warning = "包含保护区域、共享公式或扩展对象，已保护原件";
      for (const path of Object.keys(parts).filter((k) => /^xl\/charts\/chart\d+.xml$/.test(k))) {
        const doc = readXML(parts[path]);
        const title = first(first(doc, "title"), "t")?.textContent;
        const kind = ["line", "bar", "scatter"].find((k) => first(doc, k + "Chart"));
        if (!kind) warning = "工作簿包含不支持的图表，已保护原件";
        charts.push({
          path,
          title,
          kind,
          series: cells(doc, "ser").map((ser) => cells(ser, "f").map((n) => n.textContent)),
        });
      }
    }
  }
  const models = new Map();
  const calc = calculator((name, r, c) => {
    const i = names.findIndex((n) => n.toLowerCase() === name.toLowerCase());
    if (i < 0) return;
    const original = book.Sheets[names[i]][addr({ r, c })];
    const value = models.get(i)?.get(r, c) ?? asText(original);
    return { value, formula: value.startsWith("=") && (!!original?.f || value !== asText(original)) };
  });
  function sheet(i) {
    if (models.has(i)) return models.get(i);
    const ws = book.Sheets[names[i]];
    const { e } = range(ws["!ref"] ?? "A1:A1");
    if ((e.r + 1) * (e.c + 1) > 2000000) throw Error("工作表范围过大，请先导出 CSV");
    const m = matrix(
      Array.from({ length: e.r + 1 }, (_, r) =>
        Array.from({ length: e.c + 1 }, (_, c) => asText(ws[addr({ r, c })])),
      ),
    );
    const initial = m.rows.slice();
    m.initial = initial;
    m.fixed = true;
    m.reset = calc.reset;
    m.display = (r, c) => (m.get(r, c).startsWith("=") ? calc.display(names[i], r, c) : m.get(r, c));
    m.merges = () => m.rows[0].merges ?? ws["!merges"] ?? [];
    m.validate = (r, c, s) => {
      if (s.length > 32767 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(s) || s === "=")
        throw Error("无效单元格内容");
      if (ods && s.startsWith("=")) throw Error("ODS 不支持修改公式");
      if (m.merges().some(({ s, e }) => r >= s.r && r <= e.r && c >= s.c && c <= e.c && (r !== s.r || c !== s.c)))
        throw Error("请先取消合并");
    };
    const oldStyles = new Map();
    if (styles && parts[paths[i]]) {
      const fonts = cells(first(styles, "fonts"), "font"),
        xfs = cells(first(styles, "cellXfs"), "xf");
      for (const cell of cells(readXML(parts[paths[i]]), "c")) {
        const font = fonts[+xfs[+(cell.getAttribute("s") || 0)]?.getAttribute("fontId")];
        if (first(font, "b") || first(font, "i"))
          oldStyles.set(cell.getAttribute("r"), { b: !!first(font, "b"), i: !!first(font, "i") });
      }
    }
    m.style = (r, c) => m.rows[r]?.style?.[c] ?? oldStyles.get(addr({ r, c })) ?? {};
    m.decorate = (box, action) => {
      if (warning || ods || !styles) throw Error("此工作簿不支持样式编辑");
      const { top, left, bottom, right } = box;
      if (action === "merge") {
        const old = m.merges(),
          hit = old.find(({ s, e }) => top >= s.r && top <= e.r && left >= s.c && left <= e.c);
        if (!hit) {
          if (top === bottom && left === right) throw Error("请先选择多个单元格");
          for (let r = top; r <= bottom; r++)
            for (let c = left; c <= right; c++)
              if ((r !== top || c !== left) && m.get(r, c)) throw Error("合并会丢失内容，请先清空其他单元格");
          if (old.some(({ s, e }) => top <= e.r && left <= e.c && bottom >= s.r && right >= s.c))
            throw Error("合并区域重叠");
        }
        const merges = hit
          ? old.filter((x) => x !== hit)
          : old.concat({ s: { r: top, c: left }, e: { r: bottom, c: right } });
        m.replace(0, 1, [{ ...m.rows[0], merges }]);
        return;
      }
      const on = !m.style(top, left)[action];
      m.replace(
        top,
        bottom - top + 1,
        m.rows.slice(top, bottom + 1).map((row, j) => {
          const style = { ...row.style };
          for (let c = left; c <= right; c++) style[c] = { ...m.style(top + j, c), [action]: on };
          return { ...row, style };
        }),
      );
    };
    models.set(i, m);
    return m;
  }
  function save() {
    if (warning) return source;
    if (!Array.from(models.values()).some((m) => m.rows.some((row, i) => row !== m.initial[i]))) return source;
    const copy = { ...parts },
      sty = styles?.cloneNode(true);
    const odoc = ods ? readXML(parts["content.xml"]) : null;
    const checks = [];
    for (let i = 0; i < names.length; i++) {
      const m = models.get(i),
        patches = [];
      if (m)
        m.rows.forEach((row, r) => {
          if (row === m.initial[r]) return;
          for (let c = 0; c < m.columns; c++) {
            const v = m.get(r, c),
              changed = v !== asText(book.Sheets[names[i]][addr({ r, c })]);
            if (changed || row.style?.[c]) patches.push([r, c, changed ? v : undefined, row.style?.[c]]);
            if (changed) checks.push([i, r, c, v]);
          }
          for (const [path, title] of Object.entries(row.titles ?? {})) {
            const doc = readXML(parts[path]);
            first(first(doc, "title"), "t").textContent = title;
            copy[path] = xml(doc);
          }
        });
      if (ods) editODS(cells(odoc, "table")[i], patches);
      else {
        const doc = readXML(parts[paths[i]]);
        editXLSX(doc, patches, sty, m?.rows[0].merges);
        m?.rows[0].addedCharts?.forEach(({ box, options }, j) =>
          attachChart(copy, paths[i], doc, names[i], box, options, j),
        );
        copy[paths[i]] = xml(doc);
      }
    }
    if (odoc) copy["content.xml"] = xml(odoc);
    if (sty) copy["xl/styles.xml"] = xml(sty);
    if (!ods) {
      const doc = readXML(parts["xl/workbook.xml"]);
      const calcPr = first(doc, "calcPr") ?? child(doc.documentElement, "calcPr");
      calcPr.setAttribute("fullCalcOnLoad", "1");
      calcPr.setAttribute("calcMode", "auto");
      copy["xl/workbook.xml"] = xml(doc);
    }
    const bytes = zipSync(copy, { level: ods ? 0 : 3 });
    const verified = read(bytes);
    if (verified.SheetNames.join("\0") !== names.join("\0")) throw Error("保存校验失败，工作表发生变化");
    for (const [i, r, c, v] of checks) {
      const result = asText(verified.Sheets[names[i]][addr({ r, c })]);
      if (result !== v && !(numeric(result) && numeric(v) && +result === +v))
        throw Error("保存校验失败 " + names[i] + "!" + addr({ r, c }));
    }
    return base64(bytes);
  }
  function convert() {
    const out = XLSX.utils.book_new();
    names.forEach((name, i) => {
      const m = sheet(i);
      const values = m.rows.map((_, r) => Array.from({ length: m.columns }, (_, c) => m.display(r, c)));
      XLSX.utils.book_append_sheet(out, XLSX.utils.aoa_to_sheet(values), name);
    });
    return base64(XLSX.write(out, { type: "array", bookType: "xlsx" }));
  }
  function chartData(chart) {
    const columns = [];
    function values(address) {
      const hit = /^(?:'((?:[^']|'')+)'|([^!]+))!(\$?[a-z]+\$?\d+(?::\$?[a-z]+\$?\d+)?)$/i.exec(address);
      if (!hit) throw Error("无法展开此图表的数据范围");
      const i = names.indexOf(hit[1]?.replaceAll("''", "'") ?? hit[2]);
      if (i === -1) throw Error("找不到图表引用的工作表");
      const { s, e } = range(hit[3].replaceAll("$", ""));
      if ((e.c - s.c + 1) * (e.r - s.r + 1) > 200000) throw Error("引用的数据范围过大");
      const result = [];
      for (let r = s.r; r <= e.r; r++) for (let c = s.c; c <= e.c; c++) result.push(sheet(i).display(r, c));
      return result;
    }
    for (const refs of chart.series) {
      if (!refs.length) continue;
      const y = values(refs.at(-1));
      const x = refs.length >= 2 ? values(refs.at(-2)) : [];
      if (!columns.length) columns.push(["X", ...(x.length === y.length ? x : y.map((_, i) => String(i + 1)))]);
      columns.push([refs.length > 2 || x.length === 1 ? values(refs[0])[0] : "Y" + columns.length, ...y]);
    }
    if (!columns.length) throw Error("没有可用的图表数据");
    return matrix(columns[0].map((_, i) => columns.map((col) => col[i] ?? "")));
  }
  return { save, sheet, convert, names, charts, warning, chartData };
}
