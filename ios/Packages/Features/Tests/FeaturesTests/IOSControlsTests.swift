import XCTest
import SwiftUI
import HubClient
import TrantorDesign
import TrantorStore
@testable import Features

@MainActor
final class IOSControlsTests: XCTestCase {
    func testDecisionDomainVerbsAndAuthenticationStayInOrder() {
        for (decline, affirm) in [("No-go", "Go with Face ID"), ("Failed", "Verified with passcode"), ("Deny", "Approve with Face ID")] {
            let actions = StandardDecisionActions(open: "Open", decline: decline, affirm: affirm)
            XCTAssertEqual(actions.orderedLabels, ["Open", decline, affirm])
        }
        XCTAssertEqual(StandardDecisionActions(open: "Open", decline: nil, affirm: "Send reply").orderedLabels, ["Open", "Send reply"])
        XCTAssertTrue(StandardDecisionCard<EmptyView>.stacksActions(at: .accessibility5))
        XCTAssertFalse(StandardDecisionCard<EmptyView>.stacksActions(at: .large))
    }

    func testBusyAndDisabledExplainWhy() {
        let busy = StandardActionState(busyLabel: "Waiting for hub", disabledReason: "Pair first")
        XCTAssertFalse(busy.isEnabled)
        XCTAssertEqual(busy.reason, "Waiting for hub")
        XCTAssertFalse(StandardActionState(disabledReason: "Pair first").isEnabled)
        XCTAssertTrue(StandardActionState().isEnabled)
    }

    func testDirtySheetDismissalAsksAndBusyCannotDismiss() {
        var state = SheetDismissalState()
        XCTAssertTrue(state.request(dirty: false, busy: false))
        XCTAssertFalse(state.request(dirty: true, busy: false))
        XCTAssertTrue(state.asksToDiscard)
        state.asksToDiscard = false
        XCTAssertFalse(state.request(dirty: true, busy: true))
        XCTAssertFalse(state.asksToDiscard)
        let observer = SheetDismissalObserver.Controller()
        var attempts = 0
        observer.blocked = true
        observer.attempted = { attempts += 1 }
        let presentation = UIPresentationController(presentedViewController: UIViewController(), presenting: nil)
        XCTAssertFalse(observer.presentationControllerShouldDismiss(presentation))
        observer.presentationControllerDidAttemptToDismiss(presentation)
        XCTAssertEqual(attempts, 1)
    }

    func testReadStateNeverInventsEmptyAndKeepsCachedRowsDuringAuthFailure() {
        var freshness = Freshness()
        XCTAssertEqual(StandardReadPresentation.resolve(hasContent: false, freshness: freshness), .pending)
        freshness.begin(step: "Reading")
        XCTAssertEqual(StandardReadPresentation.resolve(hasContent: false, freshness: freshness), .pending)
        freshness.fromCache(savedAt: Date(timeIntervalSince1970: 10))
        XCTAssertEqual(StandardReadPresentation.resolve(hasContent: false, freshness: freshness), .pending)
        freshness.failed(HubError.unauthorized("expired"))
        XCTAssertEqual(StandardReadPresentation.resolve(hasContent: true, freshness: freshness), .content)
        XCTAssertEqual(StandardReadPresentation.resolve(hasContent: false, freshness: freshness), .failure)
        XCTAssertEqual(freshness.failure?.recovery.label, "Pair again")
        freshness.fresh()
        XCTAssertEqual(StandardReadPresentation.resolve(hasContent: false, freshness: freshness), .empty)
    }

    func testComposerValidationRetainsDraftAndPhotoOnlySend() {
        XCTAssertEqual(StandardComposerPolicy.disabledReason(text: " ", hasAttachments: false, preparing: false, unavailable: nil), "Enter a message.")
        XCTAssertNil(StandardComposerPolicy.disabledReason(text: "", hasAttachments: true, preparing: false, unavailable: nil))
        XCTAssertEqual(StandardComposerPolicy.disabledReason(text: "hello", hasAttachments: true, preparing: true, unavailable: nil), "Preparing photos…")
        XCTAssertNotNil(StandardComposerPolicy.disabledReason(text: String(repeating: "x", count: 8_001), hasAttachments: false, preparing: false, unavailable: nil))
        XCTAssertNil(StandardComposerPolicy.disabledReason(text: String(repeating: "x", count: 8_000), hasAttachments: false, preparing: false, unavailable: nil))
    }

    func testSelectedSeatHasExactAccessibleIdentity() {
        let row = StandardSeatRow(name: "Codex 15", project: "trantor", vendor: .codex, status: .waiting,
                                  age: "2 minutes", waitingFor: "card 14969", selected: true, action: {})
        XCTAssertEqual(row.accessibilityText, "Codex 15, trantor, Waiting for card 14969, 2 minutes")
        XCTAssertTrue(row.selected)
    }

    private func size<V: View>(_ view: V, width: CGFloat, type: DynamicTypeSize = .large) -> CGSize {
        let host = UIHostingController(rootView: view.environment(\.dynamicTypeSize, type))
        return host.sizeThatFits(in: CGSize(width: width, height: 10_000))
    }

    func testControlsKeep44PointTargetsAndBoardRowsGrow() {
        XCTAssertGreaterThanOrEqual(size(StandardAction(title: "Open", action: {}), width: 320).height, 44)
        XCTAssertGreaterThanOrEqual(size(StandardRemovePhoto(name: "Photo", remove: {}), width: 44).height, 44)
        let row = StandardCardRow(number: 14971, title: "A long card title that must wrap when text is large", status: "blocked", metadata: "Hard · 2 minutes", action: {})
        let normal = size(row, width: 320)
        let large = size(row, width: 320, type: .accessibility5)
        XCTAssertGreaterThanOrEqual(normal.height, 64)
        XCTAssertGreaterThan(large.height, normal.height)
        XCTAssertLessThanOrEqual(large.width, 320)
    }

    func testDecisionAndSegmentsFitLargestTextInPhoneAndTabletWidths() {
        let card = StandardDecisionCard(title: "Approve requested scope", project: "trantor", context: "Requested 2 minutes ago",
                                        actions: StandardDecisionActions(open: "Open", decline: "Deny", affirm: "Approve with Face ID"),
                                        onOpen: {}, onDecline: {}, onAffirm: {}) { Text("Evidence remains readable.") }
        for width: CGFloat in [320, 466, 669, 834] {
            let measured = size(card, width: width, type: .accessibility5)
            XCTAssertLessThanOrEqual(measured.width, width + 1)
            XCTAssertGreaterThan(measured.height, 3 * 44)
        }
        let segments = StandardSegments(options: [(0, "Chat"), (1, "Board"), (2, "Crew")], selection: .constant(1))
        XCTAssertGreaterThanOrEqual(size(segments, width: 320, type: .accessibility5).height, 3 * 44)
    }
}
