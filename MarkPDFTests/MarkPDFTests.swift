import XCTest
@testable import MarkPDF

final class MarkPDFTests: XCTestCase {
  func testProductIdentityAndWelcome() throws {
    let bundle = Bundle.main
    XCTAssertEqual(bundle.object(forInfoDictionaryKey: "CFBundleName") as? String, "Figfold")
    XCTAssertEqual(bundle.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String, "Figfold")
    XCTAssertEqual(bundle.bundleURL.lastPathComponent, "Figfold.app")
    XCTAssertNotNil(bundle.url(forResource: "AppIcon", withExtension: "icns"))
    XCTAssertTrue(EditorStore.welcomeDocumentZH.contains("Figfold 研页"))
    XCTAssertTrue(EditorStore.welcomeDocumentEN.contains("Figfold"))
  }

  func testDocumentTypesSurvivePackaging() throws {
    let types = try XCTUnwrap(Bundle.main.infoDictionary?["UTImportedTypeDeclarations"] as? [[String: Any]])
    let declared = Set(types.compactMap { $0["UTTypeIdentifier"] as? String })
    XCTAssertTrue(declared.isSuperset(of: ["net.daringfireball.markdown", "org.jsonlines.jsonl", "org.apache.parquet"]))
  }
}
