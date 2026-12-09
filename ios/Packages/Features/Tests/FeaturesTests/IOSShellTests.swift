import SwiftUI
import UIKit
import XCTest
import HubClient
import TrantorDesign
import TrantorStore
@testable import Features

/// Navigation state remains independent of system bar placement.
@MainActor
final class IOSShellTests: XCTestCase {
    // MARK: Destinations and badge

    func testFourDestinationsInOrderWithBadgeOnlyOnNow() {
        XCTAssertEqual(AppDestination.allCases.map(\.title), ["Now", "Projects", "Fleet", "Activity"])
        XCTAssertEqual(AppSection.tabs.map(\.destination), AppDestination.allCases)
        XCTAssertEqual(AppDestination.now.badge(needsYou: 4), 4)
        for destination in [AppDestination.projects, .fleet, .activity] {
            XCTAssertEqual(destination.badge(needsYou: 4), 0, "\(destination) must not carry a badge")
        }
        XCTAssertEqual(AppDestination.now.badge(needsYou: -1), 0)
    }

    // MARK: Old routes

    func testOldRoutesLandInTheFourDestinationLayout() {
        let model = AppModel(stub: StubHub(), demo: true)
        let cases: [(String, AppDestination)] = [("decisions", .now), ("now", .now), ("projects", .projects),
                                                 ("feed", .activity), ("inbox", .activity), ("activity", .activity),
                                                 ("fleet", .fleet), ("cost", .fleet)]
        for (raw, expected) in cases {
            let section = try? XCTUnwrap(AppSection(rawValue: raw))
            model.selection = section ?? .now
            XCTAssertEqual(model.destination, expected, "route \(raw)")
        }
        model.selection = .feed
        XCTAssertEqual(model.activitySegment, .events)
        XCTAssertEqual(model.selection, .feed)
        model.selection = .inbox
        XCTAssertEqual(model.activitySegment, .messages)
        XCTAssertEqual(model.selection, .inbox)
        model.selection = .cost
        XCTAssertEqual(model.fleetSegment, .cost)
        XCTAssertEqual(model.selection, .cost)
        // trantor://decisions and the -tab decisions launch argument both write .decisions.
        model.selection = .decisions
        XCTAssertEqual(model.destination, .now)
        // Settings opens over the current place instead of replacing it.
        model.selection = .projects
        model.selection = .settings
        XCTAssertTrue(model.settingsSelected)
        XCTAssertEqual(model.destination, .projects)
    }

    // MARK: Targets and fallback

    func testTargetsSelectTheExactItem() {
        let model = AppModel(stub: StubHub(), demo: true)
        model.open(.decision("gate-7"))
        XCTAssertEqual(model.destination, .now)
        XCTAssertEqual(model.selectedDecision, "gate-7")
        model.open(.project("trantor", section: "crew"))
        XCTAssertEqual(model.destination, .projects)
        XCTAssertEqual(model.openProject, "trantor")
        XCTAssertEqual(model.openProjectSection, "crew")
        model.open(.seat("kimi-10"))
        XCTAssertEqual(model.destination, .fleet)
        XCTAssertEqual(model.fleetSegment, .seats)
        XCTAssertEqual(model.selectedSeat, "kimi-10")
        model.open(.thread("codex-8"))
        XCTAssertEqual(model.destination, .activity)
        XCTAssertEqual(model.activitySegment, .messages)
        XCTAssertEqual(model.selectedThread, "codex-8")
        // The item has gone: Now, not a dead screen.
        model.open(.decision("gone"))
        model.fallBackToNow()
        XCTAssertEqual(model.destination, .now)
        XCTAssertNil(model.selectedDecision)
    }

    func testRouteArrivingBeforePairingIsKeptAndAppliedAfter() async {
        let hub = StubHub()
        let settings = SettingsStore(defaults: UserDefaults(suiteName: "shell-\(UUID().uuidString)")!,
                                     keyStore: InMemoryKeyStore(), makeAPI: { _, _ in hub })
        let model = AppModel(settings: settings, cache: StoreCache(directory: nil))
        XCTAssertFalse(model.isReady)
        model.open(.thread("codex-8"))
        XCTAssertEqual(model.pendingTarget, .thread("codex-8"))
        XCTAssertEqual(model.destination, .now, "Nothing moves before the app is ready")
        XCTAssertFalse(model.resumePendingTarget())
        await settings.pair(hub: "100.64.0.10:4477", token: "tok", deviceName: "ios-shell")
        XCTAssertTrue(model.isReady)
        XCTAssertTrue(model.resumePendingTarget())
        XCTAssertNil(model.pendingTarget)
        XCTAssertEqual(model.destination, .activity)
        XCTAssertEqual(model.selectedThread, "codex-8")
    }

    func testPhoneContentUsesOneShellInEveryPose() {
        for size in [CGSize(width: 466, height: 678), CGSize(width: 951, height: 669), CGSize(width: 669, height: 951)] {
            XCTAssertEqual(ShellLayout.resolve(idiom: .phone, horizontal: .regular, size: size), .tabs)
        }
    }

    func testFoldClearUsesReservedFrameOnce() {
        XCTAssertEqual(duoFoldClearInset(width: 951, divisions: [CGRect(x: 460, y: 0, width: 30, height: 669)]), 490)
        XCTAssertEqual(duoFoldClearInset(width: 466, divisions: []), 0)
        XCTAssertEqual(duoFoldClearInset(width: 669, divisions: [CGRect(x: 0, y: 460, width: 669, height: 30)]), 0)
    }

    // MARK: Rendered shell

    func testSystemTabsKeepFourDestinationsAndNowBadgeAcrossResizing() async throws {
        let model = AppModel(stub: DemoData.hub(), demo: true)
        await model.refreshAll()
        XCTAssertGreaterThan(model.decisions.pendingCount, 0, "Demo data must have decisions or the badge proves nothing")
        let pose = Pose()
        let (window, host, restore) = show(model: model, pose: pose, frame: CGRect(x: 0, y: 0, width: 466, height: 678))
        defer { restore() }
        try await settle(window)
        let bar = try XCTUnwrap(tabBars(window).first { !$0.isHidden && $0.alpha > 0 })
        let items = try XCTUnwrap(bar.items)
        XCTAssertEqual(items.map(\.title), ["Now", "Projects", "Fleet", "Activity"])
        XCTAssertEqual(items.first?.badgeValue, "\(model.decisions.pendingCount)")
        XCTAssertEqual(items.dropFirst().compactMap(\.badgeValue), [], "Only Now has a badge")
        attach(window, "shell-closed-466x678")

        model.selection = .projects
        window.frame = CGRect(x: 0, y: 0, width: 951, height: 669)
        pose.sizeClass = .regular
        try await settle(window)
        XCTAssertEqual(tabBars(window).first?.items?.map(\.title), ["Now", "Projects", "Fleet", "Activity"])
        XCTAssertEqual(model.destination, .projects)
        attach(window, "shell-open-landscape-951x669")

        window.frame = CGRect(x: 0, y: 0, width: 669, height: 951)
        try await settle(window)
        XCTAssertTrue(tabBars(window).contains { !$0.isHidden && $0.alpha > 0 }, "Open portrait keeps the bottom tab bar")
        XCTAssertEqual(model.destination, .projects, "Selection survives the pose change")
        _ = host
        attach(window, "shell-open-portrait-669x951")
    }

    func testDraftAndProjectSurvivePoseChanges() async throws {
        let model = AppModel(stub: DemoData.hub(), demo: true)
        await model.refreshAll()
        model.open(.project("trantor", section: "chat"))
        let pose = Pose()
        let (window, _, restore) = show(model: model, pose: pose, frame: CGRect(x: 0, y: 0, width: 466, height: 678))
        defer { restore() }
        try await settle(window)
        let draft = "Keep this draft through the fold."
        let editor = try XCTUnwrap(descendants(window).compactMap { $0 as? UITextView }.first)
        editor.text = draft
        editor.delegate?.textViewDidChange?(editor)
        try await settle(window)
        for (frame, sizeClass) in [(CGRect(x: 0, y: 0, width: 951, height: 669), UserInterfaceSizeClass.regular),
                                   (CGRect(x: 0, y: 0, width: 669, height: 951), .regular),
                                   (CGRect(x: 0, y: 0, width: 466, height: 678), .compact)] {
            window.frame = frame
            pose.sizeClass = sizeClass
            try await settle(window)
            XCTAssertEqual(model.destination, .projects)
            XCTAssertEqual(model.openProject, "trantor")
            XCTAssertEqual(model.chat(project: "trantor").draft, draft)
            XCTAssertTrue(descendants(window).compactMap { $0 as? UITextView }.contains { $0.text == draft },
                          "The draft stays in the composer at \(frame.size)")
        }
    }

    func testInactiveNowCannotSelectATabWhenItReceivesRegularWidth() async throws {
        let model = AppModel(stub: DemoData.hub(), demo: true)
        await model.refreshAll()
        model.destination = .projects
        let window = TestWindow.make()
        let previous = TestWindow.keyWindow
        window.rootViewController = UIHostingController(rootView: DecisionsView().environment(model)
            .environment(\.horizontalSizeClass, .regular).trantorTheme())
        window.makeKeyAndVisible()
        defer {
            model.stopFeed()
            window.isHidden = true
            window.rootViewController = nil
            previous?.makeKeyAndVisible()
        }
        try await settle(window)
        XCTAssertEqual(model.destination, .projects, "An inactive tab's automatic selection must not route the shell")
    }

    // MARK: Helpers

    @Observable final class Pose {
        var sizeClass: UserInterfaceSizeClass = .compact
    }

    private struct Harness: View {
        let model: AppModel
        let pose: Pose
        var body: some View {
            RootView().environment(model)
                .environment(\.horizontalSizeClass, pose.sizeClass)
                .trantorTheme()
        }
    }

    private func show(model: AppModel, pose: Pose, frame: CGRect) -> (UIWindow, UIViewController, () -> Void) {
        let previous = TestWindow.keyWindow
        let host = UIHostingController(rootView: Harness(model: model, pose: pose))
        let window = TestWindow.make()
        window.frame = frame
        window.rootViewController = host
        window.makeKeyAndVisible()
        return (window, host, {
            model.stopFeed()
            window.isHidden = true
            window.rootViewController = nil
            previous?.makeKeyAndVisible()
        })
    }

    private func settle(_ window: UIWindow) async throws {
        try await Task.sleep(for: .seconds(1))
        window.layoutIfNeeded()
    }

    private func descendants(_ view: UIView) -> [UIView] { [view] + view.subviews.flatMap(descendants) }

    private func tabBars(_ window: UIWindow) -> [UITabBar] { descendants(window).compactMap { $0 as? UITabBar } }

    private func attach(_ window: UIWindow, _ name: String) {
        let attachment = XCTAttachment(image: UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
            window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
        })
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
