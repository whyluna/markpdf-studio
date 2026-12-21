import { describe, expect, it } from "vitest";
import { CSVSheet, parseCSV, columnName, fieldValue } from "./csv.js";

describe("CSV grid", () => {
  it("retains the BOM, quoting, number text, ragged rows, embedded CRLF and mixed record endings", () => {
    const source='\uFEFFid,label,reading,\r\n0001,"a,b ""quoted""\r\nc",1.230e+08,\n9999999999999999999,\r';
    const s=new CSVSheet(source);
    expect(s.columns).toBe(4);
    expect(s.rows).toHaveLength(3);
    expect(s.get(1,1)).toBe('a,b "quoted"\r\nc');
    expect(s.text()).toBe(source);
    s.write(1,1,[['x"y,z']]);
    expect(s.text()).toBe(source.replace('a,b ""quoted""\r\nc','x""y,z'));
    s.undo();
    expect(s.text()).toBe(source);
  });
  it("identifies semicolon and tab separators even with quoted punctuation and decimal commas", () => {
    const s=new CSVSheet('a;b;c\n1,2;2,3;3,4\n2,4;4,5;4,6');
    expect(s.get(1,2)).toBe("3,4");
    expect(new CSVSheet('id\t"item, label;"\n2\t"3,45"').delimiter).toBe("\t");
    expect(new CSVSheet('x,y\n"",').get(1,1)).toBe("");
    expect(() => parseCSV('header,val\n"unfinished,3')).toThrow();
  });
  it("pastes a range with multiline text as one undo and redo operation", () => {
    const s=new CSVSheet("first,second\r\n1,2");
    s.write(1,1,[["a,b","<b>"],["x\ny",' "quoted"\t'],["3",""]]);
    expect(s.text()).toBe('first,second\r\n1,"a,b",<b>\r\n,"x\ny"," ""quoted""\t"\r\n,3,');
    const copied=s.copy({top:1,left:1,right:2,bottom:3});
    expect(parseCSV(copied,"\t").rows.map(r=>r.fields.map(fieldValue))).toEqual([["a,b","<b>"],["x\ny",' "quoted"\t'],["3",""]]);
    s.undo();
    expect(s.text()).toBe("first,second\r\n1,2");
    s.undo(true);
    expect(s.rows).toHaveLength(4);
    s.undo();
    s.write(1,0,[["001"]]);
    expect(s.undo(true)).toBe(false);
  });
  it("keeps a final empty record, including in a one-column table", () => {
    const s=new CSVSheet("a");
    s.row(1);
    expect(new CSVSheet(s.text()).rows).toHaveLength(2);
    s.column(1);
    s.row(0,true);
    expect(s.text()).toBe('"",');
    s.column(0,true);
    s.row(0,true);
    expect(s.text()).toBe("");
    expect(s.columns).toBe(1);
    expect(columnName(26)).toBe("AA");
    expect(columnName(701)).toBe("ZZ");
  });
});
