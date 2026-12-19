import XCTest
@testable import TrantorCore

final class SessionControlsTests: XCTestCase {
    func testOldDesktopOmitsControlsAndNewDesktopPreservesActualModel() throws {
        let old = try JSONDecoder().decode(ChatSnapshot.self, from: Data("{}".utf8))
        XCTAssertNil(old.meta.controls)
        let raw = #"{"meta":{"model":"claude-sonnet","controls":{"models":[{"value":"opus","label":"Opus"}],"mode":"plan"}}}"#
        let snapshot = try JSONDecoder().decode(ChatSnapshot.self, from: Data(raw.utf8))
        XCTAssertEqual(snapshot.meta.model, "claude-sonnet")
        XCTAssertEqual(snapshot.meta.controls?.models.first?.value, "opus")
        XCTAssertEqual(snapshot.meta.controls?.mode, "plan")
    }
    func testActualStateAndAdvertisedChoicesDecode() throws {
        let raw = #"{"models":[{"value":"opus","label":"Opus"},42],"modes":[{"value":"auto","label":"Auto"}],"permissions":[{"value":"auto","label":"Full auto"}],"mode":"auto","permission":"auto"}"#
        let controls = try JSONDecoder().decode(SessionControls.self, from: Data(raw.utf8))
        XCTAssertEqual(controls.models.map(\.value), ["opus"])
        XCTAssertEqual(controls.mode, "auto")
        XCTAssertEqual(controls.permission, "auto")
    }
    func testMissingActualStateStaysUnknown() throws {
        let controls = try JSONDecoder().decode(SessionControls.self, from: Data("{}".utf8))
        XCTAssertNil(controls.mode)
        XCTAssertNil(controls.permission)
        XCTAssertTrue(controls.models.isEmpty)
    }
}
