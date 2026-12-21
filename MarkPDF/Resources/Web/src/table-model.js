import { CSVSheet, encodeField, columnName, fieldValue } from "./csv.js";
import { parse, stringify, isLosslessNumber } from "lossless-json";

export function matrix(rows) {
  const m = new CSVSheet("", ",");
  m.rows = rows.map((row) => ({ fields: row.map((x) => encodeField(String(x ?? ""), ",")), end: "\n" }));
  if (!m.rows.length) m.rows.push({ fields: [""], end: "" });
  m.countColumns();
  return m;
}
function lines(raw) {
  const records = raw.match(/[^\r\n]*(?:\r\n?|\n|$)/g) ?? [];
  if (records.at(-1) === "") records.pop();
  return records.map((s) => ({ text: s.replace(/[\r\n]+$/, ""), end: s.match(/[\r\n]+$/)?.[0] ?? "" }));
}

export function fixedSheet(raw, widths) {
  if (!widths.length || widths.some((x) => !Number.isInteger(x) || x < 1 || x > 32768))
    throw Error("请输入正整数列宽");
  const bom = raw.startsWith("\ufeff") ? "\ufeff" : "";
  const records = lines(raw.slice(bom.length));
  const values = records.map(({ text }) => {
    const chars = Array.from(text);
    let pos = 0;
    return [...widths.map((w) => chars.slice(pos, (pos += w)).join("")), chars.slice(pos).join("")];
  });
  const m = matrix(values);
  m.fixed = true;
  if (!records.length) throw Error("空文件请先使用分隔模式添加数据");
  m.validate = (r, c, s) => {
    if (/[\r\n]/.test(s) || (widths[c] && Array.from(s).length > widths[c])) throw Error("内容超出固定列宽");
  };
  m.text = () =>
    bom +
    records
      .map(({ end }, r) => {
        const fields = values[r].map((_, c) => m.get(r, c));
        return (
          fields
            .map((s, c) =>
              widths[c] && fields.slice(c + 1).some(Boolean)
                ? s + " ".repeat(widths[c] - Array.from(s).length)
                : s,
            )
            .join("") + end
        );
      })
      .join("");
  return m;
}

export function jsonSheet(raw, jsonl, columns = []) {
  const bom = raw.startsWith("\ufeff") ? "\ufeff" : "";
  const text = raw.slice(bom.length);
  const records = jsonl ? lines(text) : [];
  const entries = records.filter((rec) => rec.text.trim());
  let incomplete = false;
  const data = jsonl ? [] : parse(text);
  if (jsonl)
    for (const rec of entries) {
      try {
        data.push(parse(rec.text));
      } catch (error) {
        if (rec !== records.at(-1) || rec.end || !data.length) throw error;
        incomplete = true;
      }
    }
  const items = Array.isArray(data) ? data : [data];
  const objects = items.every(
    (x) => x !== null && typeof x === "object" && !Array.isArray(x) && !isLosslessNumber(x),
  );
  const keys = objects ? [...new Set([...columns, ...items.flatMap(Object.keys)])] : ["value"];
  if (!keys.length) keys.push("value");
  const previous = (r, c) =>
    objects ? (Object.hasOwn(items[r - 1], keys[c]) ? items[r - 1][keys[c]] : undefined) : items[r - 1];
  const show = (x) => (typeof x === "string" ? x : x === undefined ? "" : stringify(x));
  const m = matrix([keys, ...items.map((_, i) => keys.map((_, j) => show(previous(i + 1, j))))]);
  m.fixed = m.synthetic = true;
  m.partial = m.readonly = incomplete;
  m.keys = keys;
  function convert(r, c, s) {
    const old = previous(r, c);
    if (typeof old === "string") return s;
    if (old === undefined && !s) return undefined;
    let next;
    try {
      next = parse(s);
    } catch {
      if (old === undefined) return s;
      throw Error("无效的 JSON 值，请检查类型和引号");
    }
    if (
      (isLosslessNumber(old) && !isLosslessNumber(next)) ||
      (typeof old === "boolean" && typeof next !== "boolean") ||
      (Array.isArray(old) && !Array.isArray(next)) ||
      (old &&
        typeof old === "object" &&
        !isLosslessNumber(old) &&
        !Array.isArray(old) &&
        (!next || typeof next !== "object" || Array.isArray(next) || isLosslessNumber(next)))
    )
      throw Error("请保持原字段的 JSON 类型");
    return next;
  }
  m.validate = convert;
  m.valueType = (r, c) => {
    if (!r) return "";
    const value = convert(r, c, m.get(r, c));
    return isLosslessNumber(value)
      ? "number"
      : value === null
        ? "null"
        : value === undefined
          ? "缺失"
          : typeof value;
  };
  m.text = () => {
    let dirty = false;
    const output = items.map((item, i) => {
      const result = objects ? { ...item } : item;
      let changed = false;
      for (let c = 0; c < keys.length; c++) {
        const value = m.get(i + 1, c);
        if (value === show(previous(i + 1, c))) continue;
        dirty = changed = true;
        const next = convert(i + 1, c, value);
        if (!objects) {
          if (jsonl) entries[i].result = stringify(next);
          return next;
        }
        Object.defineProperty(result, keys[c], { value: next, enumerable: true, configurable: true });
      }
      if (jsonl) entries[i].result = changed ? stringify(result) : entries[i].text;
      return result;
    });
    if (!dirty) return raw;
    if (jsonl) return bom + records.map((rec) => (rec.result ?? rec.text) + rec.end).join("");
    const eol = text.match(/\r\n|\n|\r/)?.[0] ?? "";
    return (
      bom +
      stringify(Array.isArray(data) ? output : output[0], null, eol ? 2 : undefined).replaceAll(
        "\n",
        eol || "\n",
      ) +
      (text.match(/\s+$/)?.[0] ?? "")
    );
  };
  return m;
}

export function numeric(v) {
  return /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?$/.test(v) && Number.isFinite(+v);
}
function compare(a, b) {
  if (numeric(a) && numeric(b)) {
    if (/^[+-]?\d+$/.test(a) && /^[+-]?\d+$/.test(b) && (a.length > 15 || b.length > 15))
      return BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0;
    return +a - +b;
  }
  return a.localeCompare(b, undefined, { numeric: true });
}
export function matches(v, op, x) {
  switch (op) {
    case "=":
      return v === x;
    case "!=":
      return v !== x;
    case ">":
      return numeric(v) && numeric(x) && +v > +x;
    case "<":
      return numeric(v) && numeric(x) && +v < +x;
    case ">=":
      return numeric(v) && numeric(x) && +v >= +x;
    case "<=":
      return numeric(v) && numeric(x) && +v <= +x;
    case "!":
      return !v.includes(x);
    default:
      return v.includes(x);
  }
}
export function statistics(values, method = "rank") {
  let count = 0,
    sum = 0,
    mean = 0,
    m2 = 0,
    min = Infinity,
    max = -Infinity;
  const nums = [];
  for (const v of values)
    if (numeric(v)) {
      const x = +v;
      count++;
      sum += x;
      min = Math.min(min, x);
      max = Math.max(max, x);
      const d = x - mean;
      mean += d / count;
      m2 += d * (x - mean);
      if (method) nums.push(x);
    }
  if (!count) return { count: 0 };
  nums.sort((a, b) => a - b);
  const quantile = (p) => {
    if (method === "rank") return nums[Math.ceil(count * p) - 1];
    const i = (count - 1) * p;
    return nums[Math.floor(i)] + (i % 1) * (nums[Math.ceil(i)] - nums[Math.floor(i)]);
  };
  return {
    count,
    sum,
    mean,
    min,
    max,
    popSD: Math.sqrt(m2 / count),
    sampleSD: count > 1 ? Math.sqrt(m2 / (count - 1)) : null,
    ...(method ? { p95: quantile(0.95), p99: quantile(0.99) } : {}),
  };
}

// All row addresses are resolved before the first mutation. A filter can therefore
// stop matching an edited row without retargeting the rest of the same paste.
export class TableView {
  constructor(model, prefs = {}, readonly = false) {
    this.model = model;
    this.readonly = readonly || !!model.readonly;
    this.configure(prefs);
  }
  configure({ header = true, filters = [], sort = [] } = {}) {
    this.header = !!(this.model.synthetic || header);
    const valid = (rule) => Number.isInteger(rule.c) && rule.c >= 0 && rule.c < this.columns;
    this.filters = filters.filter(valid);
    this.sort = sort.filter(valid);
    this.rebuild();
  }
  settings() {
    return { header: this.header, filters: this.filters, sort: this.sort };
  }
  get columns() {
    return this.model.columns;
  }
  get undoStack() {
    return this.model.undoStack;
  }
  get redoStack() {
    return this.model.redoStack;
  }
  get projected() {
    return !!(this.sort.length || this.filters.length);
  }
  rebuild() {
    this.model.reset?.();
    const ids = [];
    for (let r = +this.header; r < this.model.rows.length; r++)
      if (this.filters.every((f) => matches(this.source(r, f.c), f.op, f.x))) ids.push(r);
    if (this.sort.length)
      ids.sort((a, b) => {
        for (const { c, desc } of this.sort) {
          const diff = compare(this.source(a, c), this.source(b, c));
          if (diff) return desc ? -diff : diff;
        }
        return a - b;
      });
    if (this.header) ids.unshift(0);
    this.rows = ids;
  }
  source(r, c) {
    return this.model.display?.(r, c) ?? this.model.get(r, c);
  }
  get(r, c) {
    return this.rows[r] == null ? "" : this.source(this.rows[r], c);
  }
  raw(r, c) {
    return this.rows[r] == null ? "" : this.model.get(this.rows[r], c);
  }
  name(c) {
    return columnName(c) + (this.header ? " · " + this.get(0, c) : "");
  }
  text() {
    return this.model.text();
  }
  undo(redo) {
    if (!this.model.undo(redo)) return false;
    this.rebuild();
    return true;
  }
  protect() {
    if (this.readonly) throw Error("当前视图只读，可导出数据副本");
  }
  patch(changes) {
    this.protect();
    if (!changes.length) return;
    const m = this.model;
    let start = m.rows.length,
      end = 0;
    const touched = new Map();
    for (const [r, c, s] of changes) {
      if (!m.rows[r] || c >= m.columns || (m.synthetic && r === 0)) throw Error("选区超出可编辑范围");
      m.validate?.(r, c, s);
      if (!touched.has(r)) touched.set(r, { ...m.rows[r], fields: m.rows[r].fields.slice() });
      const fields = touched.get(r).fields;
      while (fields.length <= c) fields.push("");
      if (fieldValue(fields[c]) !== s) fields[c] = encodeField(s, m.delimiter, fields[c].startsWith('"'));
      start = Math.min(r, start);
      end = Math.max(r, end);
    }
    m.replace(
      start,
      end - start + 1,
      m.rows.slice(start, end + 1).map((row, i) => touched.get(i + start) ?? row),
    );
    this.rebuild();
  }
  write(r, c, values) {
    this.protect();
    if (!this.projected && !this.model.fixed) {
      this.model.write(r, c, values);
      this.rebuild();
      return;
    }
    this.patch(values.flatMap((row, i) => row.map((v, j) => [this.rows[r + i], c + j, v])));
  }
  structural(axis, i, remove) {
    this.protect();
    if (this.projected || this.model.fixed || this.model.paged) throw Error("当前视图不支持改变行列结构");
    this.model[axis](i, remove);
    this.rebuild();
  }
  row(...args) {
    this.structural("row", ...args);
  }
  column(...args) {
    this.structural("column", ...args);
  }
  copy(box) {
    return CSVSheet.prototype.copy.call(this, box);
  }
  search(needle, replacement, all = false) {
    const changes = [],
      hidden = new Set(),
      visible = new Set(this.rows);
    if (needle)
      for (const r of all ? this.model.rows.keys() : this.rows) {
        if (this.header && r === 0) continue;
        for (let c = 0; c < this.columns; c++) {
          const before = this.model.get(r, c);
          if (!before.includes(needle)) continue;
          if (!visible.has(r)) hidden.add(r);
          changes.push([r, c, before.replaceAll(needle, () => replacement), before]);
        }
      }
    return { changes, hidden: hidden.size };
  }
  *values(box) {
    for (let r = box.top; r <= box.bottom; r++) for (let c = box.left; c <= box.right; c++) yield this.get(r, c);
  }
  toCSV() {
    const rows = this.rows.map((_, r) =>
      Array.from({ length: this.columns }, (_, c) => encodeField(this.get(r, c), ",")).join(","),
    );
    return rows.join("\r\n") + "\r\n";
  }
  markdown({ top, left, bottom, right }) {
    const rows = [];
    const escape = (s) =>
      s
        .replaceAll("\\", "\\\\")
        .replaceAll("|", "\\|")
        .replaceAll("<", "&lt;")
        .replace(/\r\n|\r|\n/g, "<br>");
    for (let r = top; r <= bottom; r++) {
      rows.push(
        "| " +
          Array.from({ length: right - left + 1 }, (_, i) => escape(this.get(r, left + i))).join(" | ") +
          " |",
      );
      if (r === top)
        rows.push(
          "| " +
            Array(right - left + 1)
              .fill("---")
              .join(" | ") +
            " |",
        );
    }
    return rows.join("\n");
  }
}
