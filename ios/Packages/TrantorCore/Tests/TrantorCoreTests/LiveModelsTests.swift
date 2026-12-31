import XCTest
@testable import TrantorCore

final class LiveModelsTests: XCTestCase {
    func testDecodesNewHubLiveItemWithTidyFields() throws {
        let json = """
        {
          "id": "item-1",
          "project": "trantor",
          "title": "Machines panel",
          "by": "gemini:trantor",
          "kind": "media",
          "state": "done",
          "mark": "approved",
          "markAt": 1798693740000,
          "markBy": "owner",
          "waitReason": "",
          "newSinceApproval": 2,
          "putAway": { "by": "owner", "at": 1798693740000, "reason": "approved", "detail": "" },
          "chatAnswer": { "text": "Looks good — keep the glow.", "at": 1798696620000, "by": "owner" },
          "entries": [
            { "id": "e1", "type": "image", "title": "First", "at": 1798693500000, "afterApproval": false },
            { "id": "e2", "type": "image", "title": "Second", "at": 1798693920000, "afterApproval": true }
          ],
          "rev": 4,
          "seen": true
        }
        """
        let item = try JSONDecoder().decode(LiveItem.self, from: Data(json.utf8))
        XCTAssertEqual(item.id, "item-1")
        XCTAssertEqual(item.mark, "approved")
        XCTAssertEqual(item.newSinceApproval, 2)
        XCTAssertEqual(item.putAway?.reason, .approved)
        XCTAssertEqual(item.chatAnswer?.text, "Looks good — keep the glow.")
        XCTAssertEqual(item.entries.count, 2)
        XCTAssertEqual(item.entries[1].afterApproval, true)
    }

    func testDecodesOldHubLiveItemWithoutTidyFields() throws {
        let json = """
        {
          "id": "legacy-1",
          "project": "alpha",
          "title": "Old render",
          "kind": "job",
          "state": "done",
          "entries": [],
          "rev": 1
        }
        """
        let item = try JSONDecoder().decode(LiveItem.self, from: Data(json.utf8))
        XCTAssertEqual(item.id, "legacy-1")
        XCTAssertNil(item.putAway)
        XCTAssertNil(item.chatAnswer)
        XCTAssertEqual(item.newSinceApproval, 0)
        XCTAssertEqual(item.waitReason, "")
    }

    func testReasonTextFormatting() {
        XCTAssertEqual(LivePutAwayReason.cardDone.doneLine(at: nil), "Its card is finished")
        XCTAssertEqual(LivePutAwayReason.newerRound.doneLine(at: nil), "A newer round replaced it")
        XCTAssertEqual(LivePutAwayReason.cardDone.tidyLine(at: nil), "its card is finished")
        XCTAssertEqual(LivePutAwayReason.newerRound.tidyLine(at: nil), "a newer round replaced it")
    }
}
