import HubClient
import SwiftUI
import TrantorDesign
import TrantorStore
import XCTest
@testable import Features

/// The Appearance setting: dark by default on a light phone, applied to the whole window so sheets and
/// bars follow, and changed live from Settings.
@MainActor
final class IOSAppearanceTests: XCTestCase {
    private func settings() -> SettingsStore {
        SettingsStore(defaults: UserDefaults(suiteName: "appearance-ui-\(UUID().uuidString)")!, keyStore: InMemoryKeyStore())
    }

    private func settle() { RunLoop.main.run(until: Date().addingTimeInterval(0.15)) }

    func testChoicesMapToTheWindowAppearance() {
        XCTAssertEqual(AppAppearance.dark.colorScheme, .dark)
        XCTAssertEqual(AppAppearance.light.colorScheme, .light)
        XCTAssertNil(AppAppearance.system.colorScheme)
        XCTAssertEqual(AppAppearance.allCases.map(\.name), ["Dark", "Light", "System"])
        XCTAssertEqual(Set(AppAppearance.allCases.map(AppearanceSettings.note(for:))).count, 3)
    }

    /// A light phone, a store with nothing saved: the window, a sheet over it and every token are dark.
    /// Picking Light or System changes the same window and the sheet already on screen.
    func testDefaultIsDarkOnALightPhoneAndSheetsFollowLive() throws {
        Fonts.register()
        let store = settings()
        let window = TestWindow.make()
        let phone = window.traitCollection.userInterfaceStyle
        let host = UIHostingController(rootView: AppearanceHost(settings: store))
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer { window.isHidden = true }
        settle()
        XCTAssertEqual(window.traitCollection.userInterfaceStyle, .dark)
        XCTAssertEqual(host.traitCollection.userInterfaceStyle, .dark)
        XCTAssertEqual(Tokens.bg.uiColor.resolvedColor(with: host.traitCollection), Tokens.plain(Tokens.bg, dark: true))

        let sheet = UIHostingController(rootView: NavigationStack { AppearanceSettings(settings: store).stage() }.trantorTheme())
        host.present(sheet, animated: false)
        settle()
        XCTAssertEqual(sheet.traitCollection.userInterfaceStyle, .dark, "a sheet is dark with the window")
        XCTAssertEqual(Tokens.panel.uiColor.resolvedColor(with: sheet.traitCollection), Tokens.plain(Tokens.panel, dark: true))

        store.appearance = .light
        settle()
        XCTAssertEqual(window.traitCollection.userInterfaceStyle, .light)
        XCTAssertEqual(sheet.traitCollection.userInterfaceStyle, .light, "the sheet on screen changes with the setting")

        store.appearance = .system
        settle()
        XCTAssertEqual(window.overrideUserInterfaceStyle, .unspecified)
        XCTAssertEqual(sheet.traitCollection.userInterfaceStyle, phone, "system follows the phone")

        store.appearance = .dark
        settle()
        XCTAssertEqual(sheet.traitCollection.userInterfaceStyle, .dark)
        sheet.dismiss(animated: false)
    }

    func testPanelLaysOutAtDefaultAndAX3() {
        Fonts.register()
        var heights: [DynamicTypeSize: CGFloat] = [:]
        for type in [DynamicTypeSize.large, .accessibility3] {
            let host = UIHostingController(rootView: AppearanceSettings(settings: settings()).dynamicTypeSize(type).frame(width: 340))
            let size = host.sizeThatFits(in: CGSize(width: 340, height: 10_000))
            XCTAssertLessThanOrEqual(size.width, 340.5, "\(type)")
            heights[type] = size.height
        }
        XCTAssertGreaterThanOrEqual(heights[.large]!, HitTarget.minimum + 40, "three choices on one row and the note")
        XCTAssertGreaterThan(heights[.accessibility3]!, 3 * HitTarget.minimum + 40, "the choices stack at accessibility sizes")
    }
}

private extension Tokens {
    /// The plain colour a token holds in one appearance, to compare a resolved colour with.
    static func plain(_ token: ColorToken, dark: Bool) -> UIColor {
        let hex = token.value(dark: dark)
        return UIColor(red: CGFloat((hex >> 16) & 0xff) / 255, green: CGFloat((hex >> 8) & 0xff) / 255,
                       blue: CGFloat(hex & 0xff) / 255, alpha: 1)
    }
}

private struct AppearanceHost: View {
    let settings: SettingsStore
    var body: some View {
        Text("Trantor").font(.tBody).stage()
            .trantorTheme()
            .trantorAppearance(settings.appearance.colorScheme)
    }
}
