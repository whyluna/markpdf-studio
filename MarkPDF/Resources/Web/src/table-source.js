import { CSVSheet } from "./csv.js";
import { jsonSheet, fixedSheet, matrix } from "./table-model.js";
import { openBook } from "./workbook.js";
import { parquetMetadataAsync, parquetReadObjects, parquetSchema } from "hyparquet";
import { decompress as zstd } from "fzstd";
import { gunzip } from "hyparquet-compressors/src/gzip.js";
import { decompressLz4, decompressLz4Raw } from "hyparquet-compressors/src/lz4.js";
import { decompressBrotli } from "hyparquet-compressors/src/brotli.js";

async function parquet(size, request) {
  const file = {
    byteLength: size,
    async slice(start, end = size) {
      if (start < 0) start += size;
      if (end < 0) end += size;
      if (start < 0 || end - start > 256 * 1024 * 1024) throw Error("Parquet 列块过大，请先拆分行组");
      const data = new Uint8Array(end - start);
      for (let i = start; i < end; i += 4 * 1024 * 1024) {
        const result = await request("bytes", { start: i, end: Math.min(end, i + 4 * 1024 * 1024) });
        data.set(
          Uint8Array.from(atob(result.data), (c) => c.charCodeAt(0)),
          i - start,
        );
      }
      return data.buffer;
    },
  };
  const metadata = await parquetMetadataAsync(file);
  const keys = parquetSchema(metadata).children.map((c) => c.element.name);
  const rows = Number(metadata.num_rows);
  const compressors = {
    GZIP: (input, n) => gunzip(input, new Uint8Array(n)),
    BROTLI: decompressBrotli,
    ZSTD: zstd,
    LZ4: decompressLz4,
    LZ4_RAW: decompressLz4Raw,
  };
  const show = (x) =>
    x == null
      ? "null"
      : x instanceof Date
        ? x.toISOString()
        : typeof x === "object"
          ? JSON.stringify(x, (_, v) => (typeof v === "bigint" ? String(v) : v))
          : String(x);
  return {
    rows,
    pages: Math.max(1, Math.ceil(rows / 8192)),
    done: true,
    async read(i) {
      const data = rows
        ? await parquetReadObjects({
            file,
            metadata,
            compressors,
            rowStart: i * 8192,
            rowEnd: Math.min(rows, (i + 1) * 8192),
          })
        : [];
      const m = matrix([keys, ...data.map((row) => keys.map((k) => show(row[k])))]);
      m.synthetic = m.readonly = true;
      return m;
    },
  };
}

export class TableSource {
  constructor(p, request) {
    Object.assign(this, p);
    this.request = request;
    this.format ||= "csv";
    this.journal = this.paged && p.text ? JSON.parse(p.text) : {};
    this.page = 0;
    this.json = ["json", "jsonl", "ndjson"].includes(this.format);
    this.delimited = ["csv", "tsv", "txt"].includes(this.format);
    this.binary = !this.json && !this.delimited;
    this.partitioned = this.paged || this.format === "parquet";
    this.prefs = JSON.parse(p.prefs || "{}");
    this.options = this.prefs.options || {};
    this.info = { pages: 1, done: !this.paged };
  }
  async init() {
    if (this.format === "parquet") {
      this.parquet = await parquet(this.size, this.request);
      this.info = this.parquet;
    } else if (this.binary) {
      this.book = openBook(this.text, this.format);
      this.readonly ||= !!this.book.warning;
    } else if (this.paged) {
      do {
        await this.poll();
        if (!this.info.pages) await new Promise((resolve) => setTimeout(resolve, 60));
      } while (!this.info.pages && !this.info.done);
    }
    return this.load(0);
  }
  async poll() {
    const result = await this.request("info");
    this.external ||= result.changed;
    if (result.partial) {
      this.readonly = true;
      this.partial = true;
    }
    if (this.paged && !this.result) this.info = result;
  }
  async read(i, patches = this.journal, header = this.prefs.header !== false) {
    if (this.parquet) return this.parquet.read(i);
    if (this.book) return this.book.sheet(i);
    let raw = this.paged ? (patches[i] ?? (await this.request("page", { index: i })).text) : this.text;
    if (raw.startsWith("\0page:")) raw = (await this.request("resolve", { text: raw })).text;
    let m;
    if (this.json) {
      m = jsonSheet(raw, this.format !== "json", this.keys);
      if (m.partial) this.partial = this.readonly = true;
      if (!i) this.keys = m.keys;
    } else if (this.options.widths) m = fixedSheet(raw, this.options.widths);
    else {
      const sep = this.options.delimiter ?? (this.format === "tsv" ? "\t" : this.separator);
      try {
        m = new CSVSheet(raw, sep);
      } catch (error) {
        if (error.message !== "unterminated" || this.paged) throw error;
        let quote = false,
          end = 0;
        for (let j = 0; j < raw.length; j++) {
          if (raw[j] === '"') quote = !quote;
          if (!quote && /[\r\n]/.test(raw[j])) end = j + 1;
        }
        if (!end) throw error;
        m = new CSVSheet(raw.slice(0, end), sep);
        this.readonly = this.partial = true;
      }
      if (!i) this.separator = m.delimiter;
    }
    if (this.paged) {
      m.fixed = m.paged = true;
      if (!this.json) {
        if (!i) this.first = m.rows[0];
        else if (header) {
          const fixedText = this.options.widths ? m.text : null;
          m.rows.unshift(this.first);
          m.synthetic = true;
          m.countColumns();
          if (fixedText) {
            m.text = () => {
              const header = m.rows.shift();
              try {
                return fixedText();
              } finally {
                m.rows.unshift(header);
              }
            };
          } else {
            const text = m.text.bind(m);
            const prefix = this.first.fields.join(m.delimiter).length + this.first.end.length;
            m.text = () => text().slice(m.bom.length + prefix);
          }
        }
      }
      m.base = raw;
      m.hadPatch = Object.hasOwn(patches, i);
    }
    return m;
  }
  async load(i) {
    let m;
    if (this.result) {
      const { perPage } = this.info;
      const response = await this.request("query", { action: "page", start: i * perPage, n: perPage });
      const rows = JSON.parse(response.rows);
      m = matrix([this.result, ...rows]);
      m.synthetic = m.readonly = true;
    } else m = await this.read(i);
    this.page = i;
    this.current = m;
    return m;
  }
  snapshot(changed = false) {
    if (!this.current || (this.readonly && !this.paged)) return this.text;
    if (this.book) return this.book.save();
    if (!this.paged) return this.current.text();
    if (changed) {
      const raw = this.current.text();
      if (!this.page && !this.json) this.first = this.current.rows[0];
      if (raw === this.current.base && !this.current.hadPatch) delete this.journal[this.page];
      else this.journal[this.page] = raw;
    }
    return Object.keys(this.journal).length ? JSON.stringify(this.journal) : "";
  }
}
