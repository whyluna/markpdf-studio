import Foundation
import WebKit
import XCTest

@testable import MarkPDF

final class TableTests: XCTestCase {
  private func temp(_ ext: String = "csv") -> URL {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent(
      UUID().uuidString + "." + ext)
    addTeardownBlock { try? FileManager.default.removeItem(at: url) }
    return url
  }

  func testEncodingRoundTrips() throws {
    for encoding in TableEncoding.allCases {
      let s: String
      switch encoding {
      case .sjis: s = "東京"
      case .western: s = "café"
      case .big5: s = "臺灣"
      case .gb18030: s = "中国𠀀"
      default: s = "中国"
      }
      let prefix = encoding.unit == 2 ? "\u{feff}" : ""
      let str = prefix + "id,score\r\n00001,\"\(s)\"\r\n"
      let url = temp()
      let data = try encoding.encode(str)
      try data.write(to: url)
      let file = try TableFile(url, override: encoding)
      XCTAssertEqual(file.initial, str)
      let edited = str.replacingOccurrences(of: "00001", with: "00002")
      try file.write(edited, to: url)
      XCTAssertEqual(try TableFile(url, override: encoding).initial, edited)
      let auto = try TableFile(url)
      XCTAssertTrue(auto.uncertain || auto.encoding == encoding)
      if encoding == .western {
        XCTAssertThrowsError(try file.write(edited + "汉字", to: url))
        XCTAssertEqual(try Data(contentsOf: url), try encoding.encode(edited))
      }
    }
  }
  private func indexed(_ url: URL) async throws -> TableFile {
    let file = try TableFile(url, pageThreshold: 2)
    let pages = try XCTUnwrap(file.pages)
    pages.start()
    for _ in 0..<500 {
      if pages.info["done"] as? Bool == true { return file }
      if let error = pages.info["error"] as? String { throw TableError.invalid(error) }
      try await Task.sleep(for: .milliseconds(10))
    }
    throw TableError.invalid("超时")
  }
  func testSparseIndexDraftAndConflict() async throws {
    let url = temp()
    let data = "id,txt\r\n" + String(repeating: "01,\"a\r\nb,c\"\r\n", count: 16500) + "02,tail"
    try Data(data.utf8).write(to: url)
    let f = try await indexed(url)
    let pages = try XCTUnwrap(f.pages)
    defer { pages.discard() }
    XCTAssertEqual(pages.info["rows"] as? Int, 16502)
    XCTAssertEqual(pages.info["pages"] as? Int, 3)
    let last = try XCTUnwrap(try pages.read(2)["text"] as? String)
    let token = try pages.stage(last.replacingOccurrences(of: "tail", with: "edited"))
    let patch = String(decoding: try JSONEncoder().encode(["2": token]), as: UTF8.self)
    pages.remember(patch)
    try await Task.sleep(for: .milliseconds(150))
    XCTAssertEqual(try TableFile(url, pageThreshold: 2).pages?.recovered, patch)
    try f.write(patch, to: url)
    XCTAssertEqual(
      try String(contentsOf: url, encoding: .utf8),
      data.replacingOccurrences(of: "tail", with: "edited"))
    let next = try await indexed(url)
    let handle = try FileHandle(forWritingTo: url)
    try handle.seekToEnd()
    try handle.write(contentsOf: Data("\r\n03,new".utf8))
    try handle.close()
    let before = try Data(contentsOf: url)
    XCTAssertThrowsError(try next.write("{}", to: url))
    XCTAssertEqual(try Data(contentsOf: url), before)
    let copy = temp()
    try next.pages?.commit("{}", to: copy, copy: true)
    XCTAssertEqual(try Data(contentsOf: copy), before.dropLast(8))
    try Data("other".utf8).write(to: url, options: .atomic)
    XCTAssertThrowsError(try next.write("{}", to: url))
    XCTAssertEqual(try String(contentsOf: url, encoding: .utf8), "other")
  }
  func testUnfinishedLogTailWaitsForRefresh() async throws {
    for (format, first, tail, end) in [
      ("jsonl", "{\"a\":1}\n", "{\"a\":", "2}\n"), ("csv", "a,b\n", "1,\"b\n", "c\"\n"),
    ] {
      let url = temp(format)
      try Data((first + tail).utf8).write(to: url)
      let file = try await indexed(url)
      let pages = try XCTUnwrap(file.pages)
      XCTAssertEqual(pages.info["partial"] as? Bool, true)
      XCTAssertEqual(try pages.read(0)["text"] as? String, first)
      XCTAssertThrowsError(try file.write("{}", to: url))
      try Data((first + tail + end).utf8).write(to: url)
      XCTAssertTrue(file.checkExternal(url))
      let next = try await indexed(url)
      XCTAssertEqual(next.pages?.info["rows"] as? Int, 2)
      XCTAssertEqual(next.pages?.info["partial"] as? Bool, false)
    }
  }

  func testDiskQueryStableOrderExportAndPercentile() throws {
    let query = try TableQuery()
    _ = try query.request(["action": "start", "names": ["id", "n"], "sort": [["desc": true]]])
    _ = try query.request([
      "action": "add", "rows": #"[[["A","2"],[2]],[["B","10"],[10]],[["C,x","2"],[2]]]"#,
    ])
    let result = try query.request(["action": "finish"])
    XCTAssertEqual(result["rows"] as? Int, 3)
    let page = try query.request(["action": "page", "start": 0, "n": 2])
    XCTAssertEqual(page["rows"] as? String, #"[["B","10"],["A","2"]]"#)
    let output = temp()
    try query.export(to: output)
    XCTAssertEqual(
      try String(contentsOf: output, encoding: .utf8), "id,n\r\nB,10\r\nA,2\r\n\"C,x\",2\r\n")
    let numbers = try TableQuery()
    _ = try numbers.request(["action": "start", "numeric": true])
    _ = try numbers.request(["action": "add", "rows": "[1,2,3,4,5]"])
    _ = try numbers.request(["action": "finish"])
    let q = try numbers.request(["action": "percentiles", "method": "linear"])
    XCTAssertEqual(try XCTUnwrap(q["p95"] as? Double), 4.8, accuracy: 0.0001)
    numbers.cancel()
    XCTAssertThrowsError(try numbers.request(["action": "page", "start": 0, "n": 2]))
  }
  func testReportOnlyReplacesUnmodifiedUniqueSnapshot() throws {
    let src = temp()
    try Data("example".utf8).write(to: src)
    let id = UUID()
    let block = "<!-- markpdf:\(id.uuidString) -->\nold\n<!-- /markpdf:\(id.uuidString) -->"
    let record = TableReport(
      id: id, source: "a.csv", report: "b.md", stamp: try TableStamp(src), created: Date(),
      configuration: "{}", block: block)
    XCTAssertEqual(
      try record.replacing(in: "before\n" + block + "\nafter", with: "new"), "before\nnew\nafter")
    XCTAssertThrowsError(try record.replacing(in: block + block, with: "new"))
    XCTAssertThrowsError(
      try record.replacing(in: block.replacingOccurrences(of: "old", with: "edited"), with: "new"))
    XCTAssertThrowsError(try TableReport.relative(src, root: src.appendingPathComponent("nested")))
  }

  @MainActor func testPageNavigationFilteredQueryAndSave() async throws {
    let url = temp()
    // Exercise the production paging threshold and the native bridge together.
    let line = String(repeating: "x", count: 1020)
    let raw =
      "id,value,notes\n" + String(repeating: "a,1," + line + "\n", count: 12000) + "b,42,last\n"
    try Data(raw.utf8).write(to: url)
    let store = EditorStore()
    store.loadFile(url)
    for _ in 0..<250 where store.isLoading { try await Task.sleep(for: .milliseconds(20)) }
    let pages = try XCTUnwrap(store.tableFile?.pages)
    pages.start()
    for _ in 0..<500 where pages.info["done"] as? Bool != true {
      try await Task.sleep(for: .milliseconds(20))
    }
    let s = store.csvSession
    s.web.frame = NSRect(x: 0, y: 0, width: 900, height: 620)
    s.sync(dark: false)
    for _ in 0..<250 where s.rows < 2 { try await Task.sleep(for: .milliseconds(20)) }
    XCTAssertTrue(s.rows > 1)
    let total = try XCTUnwrap(pages.info["pages"] as? Int)
    _ = try await s.web.evaluateJavaScript(
      """
      const el=id=>document.getElementById(id);
      el("rules").click();
      const buttons=()=>Array.from(document.querySelectorAll("dialog button"));
      buttons().find(b=>b.textContent.includes("筛选条件")).click();
      document.querySelector("dialog input[type=text]").value="b";
      buttons().find(b=>b.textContent==="查询全表").click();
      """)
    for _ in 0..<300 where s.rows != 2 { try await Task.sleep(for: .milliseconds(20)) }
    let answer = try await s.web.evaluateJavaScript(
      """
      document.querySelector('.cell[data-row="1"][data-col="1"] span')?.textContent
      """)
    XCTAssertEqual(answer as? String, "42")
    _ = try await s.web.evaluateJavaScript("el('original').click()")
    for _ in 0..<100 where s.rows == 2 { try await Task.sleep(for: .milliseconds(20)) }
    let firstRows = s.rows
    _ = try await s.web.evaluateJavaScript(
      "el('page').value='\(total)'; el('page').dispatchEvent(new Event('change'))")
    for _ in 0..<120 where s.rows == firstRows { try await Task.sleep(for: .milliseconds(20)) }
    XCTAssertTrue(s.rows < firstRows)
    _ = try await s.web.evaluateJavaScript(
      """
      const grid=document.getElementById('grid');
      grid.dispatchEvent(new KeyboardEvent('keydown',{key:"ArrowDown"}));
      grid.dispatchEvent(new KeyboardEvent('keydown',{key:"Enter"}));
      document.getElementById("edit").value="changed";
      """)
    let ok = await store.refreshFromKernel()
    XCTAssertTrue(ok)
    XCTAssertTrue(store.hasUnsavedChanges)
    let saved = await store.saveDocument()
    XCTAssertTrue(saved)
    let disk = try String(contentsOf: url, encoding: .utf8)
    XCTAssertTrue(disk.contains("\nchanged,"))
    for _ in 0..<100 where store.isLoading { try await Task.sleep(for: .milliseconds(20)) }
    XCTAssertTrue(disk.hasSuffix(",42,last\n"))
  }

  @MainActor func testJSONGridAndChart() async throws {
    let url = temp("jsonl")
    let data = "{\"id\":\"001\",\"t\":2.5}\r\n{\"id\":\"002\",\"t\":3.5}\n"
    try Data(data.utf8).write(to: url)
    let store = EditorStore()
    store.loadFile(url)
    for _ in 0..<200 where store.isLoading { try await Task.sleep(for: .milliseconds(20)) }
    let s = store.csvSession
    s.web.frame = NSRect(x: 0, y: 0, width: 850, height: 600)
    s.sync(dark: false)
    for _ in 0..<200 where s.rows == 0 { try await Task.sleep(for: .milliseconds(20)) }
    XCTAssertEqual(s.rows, 3)
    _ = try await s.web.evaluateJavaScript(
      """
      const grid=document.querySelector('#grid');
      const key=key=>grid.dispatchEvent(new KeyboardEvent("keydown",{key}));
      key("ArrowDown");key("ArrowRight");key("Enter");
      document.getElementById("edit").value="4.25";
      """)
    let ok = await store.refreshFromKernel()
    XCTAssertTrue(ok)
    XCTAssertTrue(store.flushPendingSave())
    XCTAssertEqual(
      try String(contentsOf: url, encoding: .utf8),
      data.replacingOccurrences(of: "2.5", with: "4.25"))
    s.command("all")
    try await Task.sleep(for: .milliseconds(100))
    let result = try await s.web.evaluateJavaScript(
      """
      document.querySelector('#chart').click();
      document.querySelector('canvas')?.width
      """)
    XCTAssertEqual(result as? Int, 1800)
  }
}
