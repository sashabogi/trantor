import SwiftUI
import UIKit
import XCTest
@testable import TrantorDesign

/// The shared list rows: one line per row whatever the text, the same height with or without a card,
/// and meters that stay inside their track.
final class ListRowsTests: XCTestCase {
    private let longTitle = "#14986 Hub authorization: a key scoped to one project can act hub-wide, so every route "
        + "checks the project of the card it touches before writing it."

    func testMeterStaysInsideItsTrack() {
        XCTAssertEqual(MeterBar.clamped(0.42), 0.42)
        XCTAssertEqual(MeterBar.clamped(1.8), 1, "Load past one core's worth fills the track, no further")
        XCTAssertEqual(MeterBar.clamped(-0.2), 0)
        XCTAssertEqual(MeterBar.clamped(.nan), 0)
        XCTAssertEqual(MeterBar.clamped(.infinity), 0)
    }

    func testRowsSpeakTheirWholeContent() {
        let working = CrewSeatDisplay(id: "a", name: "codex-15", vendor: "codex", state: .working, cardLine: "#12 Board")
        XCTAssertEqual(SeatListRow.spoken(working, trailing: "studio"), "codex-15, Working, #12 Board, studio")
        let ready = CrewSeatDisplay(id: "b", name: "kimi-10", vendor: "kimi", state: .ready)
        XCTAssertEqual(SeatListRow.spoken(ready, trailing: ""), "kimi-10, Ready, No card")
        XCTAssertEqual(ThreadListRow.unreadWord(0), "Read")
        XCTAssertEqual(ThreadListRow.unreadWord(1), "1 unread")
        XCTAssertEqual(ThreadListRow.unreadWord(3), "3 unread")
        XCTAssertEqual(ScreenHeading.spoken(lead: "Live", subtitle: "11 events"), "Live, 11 events")
        XCTAssertEqual(ScreenHeading.spoken(lead: nil, subtitle: "8 seats"), "8 seats")
    }

    @MainActor func testSeatRowIsOneHeightWithALongCardOrNone() {
        for type in [DynamicTypeSize.large, .accessibility3] {
            let short = seatRow(cardLine: "#12 Board", type: type)
            let long = seatRow(cardLine: longTitle, type: type)
            let none = seatRow(cardLine: nil, type: type)
            XCTAssertEqual(long.height, short.height, accuracy: 0.5, "A long card stays on one line at \(type)")
            XCTAssertEqual(none.height, short.height, accuracy: 0.5, "A seat without a card is as tall at \(type)")
            XCTAssertLessThanOrEqual(long.width, 380.5, "The row never grows past its list at \(type)")
            XCTAssertGreaterThanOrEqual(short.height, HitTarget.minimum)
        }
    }

    @MainActor func testEventAndThreadRowsKeepOneLine() {
        for type in [DynamicTypeSize.large, .accessibility3] {
            let shortEvent = fitted(EventListRow(icon: .board, project: "trantor", text: "#12 moved", time: "10:36"), type: type)
            let longEvent = fitted(EventListRow(icon: .board, project: "trantor", text: longTitle, time: "10:36"), type: type)
            XCTAssertEqual(longEvent.height, shortEvent.height, accuracy: 0.5, "Events are one line at \(type)")
            XCTAssertGreaterThanOrEqual(shortEvent.height, HitTarget.minimum)
            let shortThread = fitted(thread(lastLine: "Done.", unread: 0), type: type)
            let longThread = fitted(thread(lastLine: longTitle, unread: 12), type: type)
            XCTAssertEqual(longThread.height, shortThread.height, accuracy: 0.5, "Threads are one height at \(type)")
            XCTAssertEqual(fitted(thread(lastLine: "", unread: 0), type: type).height, shortThread.height, accuracy: 0.5)
        }
    }

    @MainActor func testChipsAndMetersDrawAtEverySize() {
        for type in [DynamicTypeSize.large, .accessibility3] {
            let chip = fitted(FilterChip("Proposals", icon: .filter, selected: true) {}, type: type)
            XCTAssertGreaterThanOrEqual(chip.height, HitTarget.minimum)
            let meter = fitted(MeterRow(label: "Memory", value: "26 / 32 GB", fraction: 0.81, tone: .warning), type: type)
            XCTAssertGreaterThan(meter.height, 5)
            let header = fitted(ProjectGroupHeader(project: "trantor", detail: "2 working"), type: type)
            XCTAssertGreaterThan(header.height, 10)
        }
    }

    @MainActor private func seatRow(cardLine: String?, type: DynamicTypeSize) -> CGSize {
        fitted(SeatListRow(seat: CrewSeatDisplay(id: "a", name: "codex-15", vendor: "codex-15:demo", state: .working, cardLine: cardLine),
                           trailing: "MacBook-Example") {}, type: type)
    }

    private func thread(lastLine: String, unread: Int) -> ThreadListRow {
        ThreadListRow(name: "codex-15", vendor: "codex-15:demo", state: .working, lastLine: lastLine, time: "6m", unread: unread) {}
    }

    @MainActor private func fitted<V: View>(_ view: V, type: DynamicTypeSize) -> CGSize {
        let host = UIHostingController(rootView: view.frame(width: 380).dynamicTypeSize(type).environment(\.colorScheme, .dark))
        return host.sizeThatFits(in: CGSize(width: 380, height: 10_000))
    }
}
