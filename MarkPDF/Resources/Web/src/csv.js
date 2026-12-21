// Raw fields are retained until the user edits them. Quoting, significant
// zeroes, record separators, the final newline and a UTF-8 BOM round-trip.
export function delimiterFor(text) {
  // Prefer a repeated column count to the total number of separators. In
  // particular, decimal commas in a semicolon-delimited file are data.
  const symbols = [",", "\t", ";", "|", " "];
  const counts = symbols.map(() => [0]);
  let quote = false, record = 0;
  for (let i = 0; i < text.length && i < 65536 && record < 16; i++) {
    const ch = text[i];
    if (ch === '"') quote = !quote;
    if (quote) continue;
    if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i+1] === "\n") i++;
      record++;
      for (const list of counts) list.push(0);
    }
    const d = symbols.indexOf(ch);
    if (d >= 0) counts[d][record]++;
  }
  const scores = counts.map(list => {
    const nonzero = list.filter(Boolean);
    const consistent = nonzero.reduce((best,n) => Math.max(best, nonzero.filter(v=>v===n).length),0);
    return consistent * 100 + nonzero.length;
  });
  return symbols[scores.indexOf(Math.max(...scores))];
}

export function parseCSV(source, delimiter = delimiterFor(source)) {
  const bom = source.startsWith("\uFEFF") ? "\uFEFF" : "";
  const rows = [];
  let start = bom.length, quoted = false, fields = [], newline;
  for (let i = start; i < source.length; i++) {
    const c = source[i];
    if (c === '"') {
      if (quoted && source[i + 1] === '"') i++;
      else if (quoted || i === start) quoted = !quoted;
    } else if (!quoted && (c === delimiter || c === "\r" || c === "\n")) {
      fields.push(source.slice(start, i));
      if (c !== delimiter) {
        const end = c === "\r" && source[i + 1] === "\n" ? "\r\n" : c;
        i += end.length - 1;
        newline ??= end;
        rows.push({fields, end});
        fields = [];
      }
      start = i + 1;
    }
  }
  if (quoted) throw new Error("unterminated");
  if (start < source.length || fields.length || !rows.length) {
    fields.push(source.slice(start));
    rows.push({fields, end:""});
  }
  return {rows, bom, delimiter, newline:newline ?? "\n"};
}

export function fieldValue(raw = "") {
  return raw.length >= 2 && raw[0] === '"' && raw.at(-1) === '"'
    ? raw.slice(1,-1).replaceAll('""', '"') : raw;
}

export function encodeField(value, delimiter, quoted = false) {
  return quoted || value.includes(delimiter) || /["\r\n]/.test(value)
    ? '"' + value.replaceAll('"', '""') + '"' : value;
}

export function columnName(i) {
  let label = "";
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) {
    label = String.fromCharCode(65 + (n - 1) % 26) + label;
  }
  return label;
}

export class CSVSheet {
  constructor(source, delimiter) {
    Object.assign(this, parseCSV(source, delimiter));
    this.undoStack = [];
    this.redoStack = [];
    this.countColumns();
  }
  countColumns() {
    this.columns = this.rows.reduce((n, row) => Math.max(n, row.fields.length), 1);
  }
  get(r,c) {
    return fieldValue(this.rows[r]?.fields[c]);
  }
  text() {
    return this.bom + this.rows.map(row => row.fields.join(this.delimiter) + row.end).join("");
  }
  // Record only the affected rows. Pasting a range is one undo transaction.
  change(start, count, rows, history = this.undoStack) {
    const old = this.rows.slice(start, start + count);
    history.push({start, count:rows.length, rows:old});
    if (history.length > 50) history.shift();
    this.rows = this.rows.slice(0, start).concat(rows, this.rows.slice(start + count));
    this.countColumns();
  }
  replace(start, count, rows) {
    // An empty last record without a terminator would disappear on reopening.
    const last = rows.at(-1);
    if (start + count >= this.rows.length && (start || rows.length > 1)
        && last && !last.end && last.fields.length === 1 && !last.fields[0]) {
      rows[rows.length-1] = {fields:['""'], end:""};
    }
    this.redoStack.length = 0;
    this.change(start, count, rows);
  }
  undo(redo = false) {
    const op = (redo ? this.redoStack : this.undoStack).pop();
    if (!op) return false;
    this.change(op.start, op.count, op.rows, redo ? this.undoStack : this.redoStack);
    return true;
  }
  write(r, c, values) {
    const extendsFile = r + values.length > this.rows.length;
    const rows = values.map((row, i) => {
      const previous = this.rows[r+i];
      const fields = previous?.fields.slice() ?? [];
      row.forEach((value, j) => {
        const before = fields[c+j];
        if (before != null && fieldValue(before) === value) return;
        if (before == null && !value && previous) return;
        while (fields.length < c+j) fields.push("");
        fields[c+j] = encodeField(value, this.delimiter, before?.startsWith('"'));
      });
      const end = extendsFile && r+i >= this.rows.length-1
        ? (i === values.length-1 ? this.rows.at(-1).end : this.newline)
        : previous.end;
      return {fields,end};
    });
    this.replace(r, values.length, rows);
  }
  row(index, remove = false) {
    const last = this.rows.length - 1;
    if (remove) {
      if (!last) return this.replace(0, 1, [{fields:[""],end:""}]);
      if (index === last) return this.replace(index-1, 2, [{...this.rows[index-1],end:this.rows[index].end}]);
      return this.replace(index, 1, []);
    }
    const fields = Array(this.columns).fill("");
    if (index > last) return this.replace(last, 1,
      [{...this.rows[last],end:this.newline},{fields,end:this.rows[last].end}]);
    this.replace(index, 0, [{fields,end:this.newline}]);
  }
  column(index, remove = false) {
    const rows = this.rows.map(({fields:before,end}) => {
      if (remove && index >= before.length) return {fields:before,end};
      const fields = before.slice();
      if (remove) fields.splice(index, 1);
      else {
        while (fields.length < index) fields.push("");
        fields.splice(index, 0, "");
      }
      return {fields:fields.length ? fields : [""],end};
    });
    this.replace(0, this.rows.length, rows);
  }
  copy({top,bottom,left,right}) {
    const lines = [];
    for (let r=top; r<=bottom; r++) {
      const fields = [];
      for (let c=left; c<=right; c++) fields.push(encodeField(this.get(r,c), "\t"));
      lines.push(fields.join("\t"));
    }
    if (lines.length > 1 && !lines.at(-1)) lines[lines.length-1] = '""';
    return lines.join("\n");
  }
}
