// @vitest-environment jsdom
import { describe, it, expect } from "vitest";
import { CSVSheet } from "./csv.js";
import { jsonSheet, fixedSheet, statistics, TableView } from "./table-model.js";
import { openBook } from "./workbook.js";
import { TableSource } from "./table-source.js";
import * as XLSX from "@e965/xlsx";
import { zipSync, unzipSync, strToU8 } from "fflate";

describe("scientific workbench", () => {
  it("pastes into sorted visible row IDs in one undo and counts hidden matches", () => {
    const csv = "id,fmt,score\r\n001,Q8,1\r\n002,BF,2\r\n003,BF,3\r\n004,Q8,4\r\n";
    const t = new TableView(new CSVSheet(csv), {
      filters: [{ c: 1, op: "=", x: "BF" }],
      sort: [{ c: 2, desc: true }],
    });
    expect(t.rows).toEqual([0, 3, 2]);
    expect(t.search("00", "x").changes.length).toBe(2);
    expect(t.search("00", "x", true).hidden).toBe(2);
    t.write(1, 2, [["0"], ["6"]]);
    expect(t.text()).toBe(csv.replace("BF,3", "BF,0").replace("BF,2", "BF,6"));
    expect(t.rows).toEqual([0, 2, 3]);
    t.undo();
    expect(t.text()).toBe(csv);
    expect(t.toCSV()).toBe("id,fmt,score\r\n003,BF,3\r\n002,BF,2\r\n");
    expect(() => t.write(2, 0, [["1"], ["2"]])).toThrow();
    expect(t.text()).toBe(csv);
  });
  it("keeps JSON types and 64-bit IDs, nested values, missing fields, blanks and line endings", () => {
    const raw = '\ufeff{"id":12345678901234567890,"ok":true,"q":{"a":1}}\r\n\r\n{"id":"002","x":null}\n';
    const t = new TableView(jsonSheet(raw, true));
    expect(t.raw(1, 0)).toBe("12345678901234567890");
    expect(() => t.write(1, 1, [["oops"]])).toThrow();
    t.write(1, 2, [['{"a":[2,3]}']]);
    expect(t.text()).toBe(raw.replace('{"a":1}', '{"a":[2,3]}'));
    t.undo();
    expect(t.text()).toBe(raw);
    const one = new TableView(jsonSheet('{"v":true}', false));
    one.write(1, 0, [["false"]]);
    expect(one.text()).toBe('{"v":false}');
  });
  it("retains fixed-width fields and validates overflow", () => {
    const m = new TableView(fixedSheet("abc01ok\r\nxy 02go", [3, 2]));
    m.write(1, 0, [["z"]]);
    expect(m.text()).toBe("abc01ok\r\nz  02go");
    expect(() => m.write(1, 1, [["123"]])).toThrow();
  });
  it("separates field names from frozen rows and retains paged headers", async () => {
    const data = ["id|cell\n1|2\n", "2|3\n3|4\n"];
    const s = new TableSource({ format: "csv", paged: true, text: "" }, async (op, { index } = {}) =>
      op === "page" ? { text: data[index] } : { pages: 2, done: true },
    );
    await s.init();
    const t = new TableView(await s.load(1));
    t.write(1, 1, [["8"]]);
    expect(JSON.parse(s.snapshot(true))).toEqual({ 1: "2|8\n3|4\n" });
    t.undo();
    expect(s.snapshot(true)).toBe("");
  });
  it("labels distinct statistical methods", () => {
    expect(statistics(["1", "2", "3", "4", "5", "", "bad"])).toMatchObject({
      count: 5,
      mean: 3,
      sampleSD: Math.sqrt(2.5),
      p95: 5,
    });
    expect(statistics(["1", "2", "3", "4", "5"], "linear").p95).toBeCloseTo(4.8);
  });
  function sample(format = "xlsx") {
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(
      book,
      XLSX.utils.aoa_to_sheet([
        ["a", "b", "c"],
        [2, 3, 0],
        [1, 4, 0],
      ]),
      "Data",
    );
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([[6, "intact"]]), "Other sheet");
    return XLSX.write(book, { type: "base64", bookType: format });
  }
  it("edits a workbook without losing sibling sheet, styles, formulas or merges", () => {
    const b = openBook(sample(), "xlsx");
    expect(b.warning).toBe("");
    const t = new TableView(b.sheet(0), { header: false });
    t.write(1, 2, [["=IF(A2>0,SUM(A2:$B$2)+'Other sheet'!$A$1,1/0)"]]);
    expect(t.get(1, 2)).toBe("11");
    t.write(2, 2, [["=C3"]]);
    expect(t.get(2, 2)).toBe("#CYCLE!");
    t.write(2, 2, [["=NOFUNC(0)"]]);
    expect(t.get(2, 2)).toBe("#NAME?");
    t.write(1, 0, [["5"]]);
    expect(t.get(1, 2)).toBe("14");
    t.write(2, 1, [["", ""]]);
    const box = { top: 2, bottom: 2, left: 0, right: 1 };
    t.model.decorate(box, "b");
    t.model.decorate(box, "merge");
    t.model.replace(0, 1, [
      {
        ...t.model.rows[0],
        addedCharts: [
          {
            box: { top: 0, left: 0, bottom: 2, right: 2 },
            options: { kind: "line", header: true, title: "A&B <图表>" },
          },
        ],
      },
    ]);
    const reopened = openBook(b.save(), "xlsx");
    expect(reopened.charts[0].title).toBe("A&B <图表>");
    expect(reopened.chartData(reopened.charts[0]).get(1, 2)).toBe("14");
    expect(reopened.sheet(1).get(0, 1)).toBe("intact");
    expect(reopened.sheet(0).display(1, 2)).toBe("14");
    expect(reopened.sheet(0).style(2, 0).b).toBe(true);
    expect(reopened.sheet(0).merges().length).toBe(1);
  });
  it("edits basic ODS and protects unsupported objects", () => {
    const ods = openBook(sample("ods"), "ods");
    expect(ods.warning).toBe("");
    new TableView(ods.sheet(0)).write(1, 1, [["6"]]);
    expect(openBook(ods.save(), "ods").sheet(0).get(1, 1)).toBe("6");
    const parts = unzipSync(new Uint8Array(Buffer.from(sample(), "base64")));
    parts["xl/vbaProject.bin"] = strToU8("placeholder");
    const raw = Buffer.from(zipSync(parts)).toString("base64");
    const b = openBook(raw, "xlsx");
    expect(b.warning).not.toBe("");
    expect(b.save()).toBe(raw);
    expect(openBook(sample("xls"), "xls").warning).not.toBe("");
  });
});
