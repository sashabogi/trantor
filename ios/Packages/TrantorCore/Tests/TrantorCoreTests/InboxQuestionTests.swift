import XCTest
@testable import TrantorCore

final class InboxQuestionTests: XCTestCase {
    func testOnlyOwnerAndPersonAsksQualify() {
        for to in ["owner", "person:sam"] {
            XCTAssertTrue(BusMessage(id: 1, to: to, kind: "ask").waitsOnOperator)
        }
        for to in ["all", "recorder", "orch:demo", "person:"] {
            XCTAssertFalse(BusMessage(id: 1, to: to, kind: "ask").waitsOnOperator)
        }
        for kind in ["", "receipt", "delivery", "alert", "status"] {
            XCTAssertFalse(BusMessage(id: 1, to: "owner", kind: kind).waitsOnOperator)
        }
    }

    func testHubLifecycleAndOptionsDecodeAndRoundTrip() throws {
        let json = #"{"id":1,"to":"owner","kind":"ask","options":["Staging","Wait"],"inboxQuestion":{"state":"open"}}"#
        var message = try JSONDecoder().decode(BusMessage.self, from: Data(json.utf8))
        XCTAssertTrue(message.waitsOnOperator)
        XCTAssertEqual(message.options, ["Staging", "Wait"])
        XCTAssertEqual(try JSONDecoder().decode(BusMessage.self, from: JSONEncoder().encode(message)), message)
        for state in ["resolved", "stale", "excluded"] {
            message.inboxQuestion = InboxQuestionState(state: state)
            XCTAssertFalse(message.waitsOnOperator)
        }
        XCTAssertNil(BusMessage(id: 2, to: "owner", kind: "ask").options)
    }
}
