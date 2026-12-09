import HubClient
import SwiftUI
import TrantorStore
import TrantorDesign
import XCTest
import WidgetKit
@testable import Features

@MainActor
final class IOSSystemTests: XCTestCase {
    func testPairingStepsGuardConnectionAndPreserveBackNavigation() {
        var flow = OnboardingFlow()
        XCTAssertEqual(flow.step, .welcome)
        flow.begin()
        XCTAssertEqual(flow.step, .scan)
        XCTAssertFalse(flow.accept("https://not-an-invite.example"))
        XCTAssertEqual(flow.step, .scan)
        XCTAssertTrue(flow.accept("trantor://enroll?hub=https%3A%2F%2Fhub.example&token=invite"))
        XCTAssertEqual(flow.step, .connect)
        flow.continueToName()
        XCTAssertEqual(flow.step, .connect)
        flow.connectionResult(false)
        XCTAssertFalse(flow.connected)
        flow.connectionResult(true)
        flow.continueToName()
        XCTAssertEqual(flow.step, .name)
        flow.back()
        XCTAssertEqual(flow.step, .connect)
        flow.continueToName()
        flow.paired()
        XCTAssertEqual(flow.step, .done)
    }

    func testInviteValidationAndNetworkRecoveryCopy() {
        for text in ["", "trantor://enroll?hub=file:///tmp&token=x", "trantor://enroll?hub=https://hub&token=", "trantor://enroll?hub=https://hub&token=a&token=b"] {
            XCTAssertNil(InviteCode.parse(text))
        }
        XCTAssertTrue(HubReachability.connectFailureCopy(forHub: "http://100.64.0.2:4477").contains("Tailscale"))
        XCTAssertFalse(HubReachability.connectFailureCopy(forHub: "https://hub.example").contains("Tailscale"))
    }

    func testSettingsUsesBundleVersionAndCalmPolicy() {
        XCTAssertEqual(SettingsView.versionLine(from: Bundle.main), "Version \(Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "?") (\(Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "?"))")
        XCTAssertFalse(SeatAstronaut.animates(focused: true, reduceMotion: false, lowPower: false, scenePhase: .active, calm: true))
        XCTAssertFalse(SeatAstronaut.animates(focused: true, reduceMotion: true, lowPower: false, scenePhase: .active, calm: false))
    }

    func testPairingAndSettingsAppearances() async throws {
        Fonts.register()
        for scheme in [ColorScheme.dark, .light] {
            let model = AppModel(stub: StubHub(), demo: true)
            try await capture(NavigationStack { PairingView() }.environment(model).trantorTheme().environment(\.colorScheme, scheme), name: "Pairing-\(scheme)")
            try await capture(NavigationStack { SettingsView() }.environment(model).trantorTheme().environment(\.colorScheme, scheme), name: "Settings-\(scheme)")
        }
    }

    func testWidgetAppearancesAndMissingCircularData() async throws {
        for scheme in [ColorScheme.dark, .light] {
            let entry = TrantorWidgetEntry(date: Date(), snapshot: TrantorWidgetProvider.preview)
            try await capture(TrantorWidgetEntryView(entry: entry, family: .systemMedium).padding().frame(width: 338, height: 158)
                .background(Palette.panel)
                .environment(\.colorScheme, scheme), name: "Widget-\(scheme)", size: CGSize(width: 360, height: 180))
            for snapshot in [nil, WidgetSnapshot.noData()] {
                let missing = TrantorWidgetEntry(date: Date(), snapshot: snapshot)
                try await capture(TrantorWidgetEntryView(entry: missing, family: .accessoryCircular).frame(width: 80, height: 80)
                    .environment(\.colorScheme, scheme),
                    name: "Widget-\(snapshot == nil ? "unpaired" : "no-data")-\(scheme)", size: CGSize(width: 100, height: 100))
            }
        }
    }

    private func capture<V: View>(_ view: V, name: String, size: CGSize? = nil) async throws {
        let previous = TestWindow.keyWindow
        let window = TestWindow.make()
        if let size { window.frame = CGRect(origin: .zero, size: size) }
        let host = UIHostingController(rootView: size == nil ? AnyView(view) : AnyView(view.ignoresSafeArea()))
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer { window.isHidden = true; window.rootViewController = nil; previous?.makeKeyAndVisible() }
        try await Task.sleep(for: .milliseconds(400))
        window.layoutIfNeeded()
        let image = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
            window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
        }
        XCTAssertGreaterThan(image.size.width, 0)
        let attachment = XCTAttachment(image: image)
        attachment.name = name; attachment.lifetime = .keepAlways
        add(attachment)
    }
}
