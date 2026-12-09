import HubClient
import XCTest
@testable import TrantorStore

@MainActor
final class AppearanceSettingsTests: XCTestCase {
    private func freshDefaults() -> UserDefaults { UserDefaults(suiteName: "appearance-\(UUID().uuidString)")! }
    private func store(_ defaults: UserDefaults) -> SettingsStore {
        SettingsStore(defaults: defaults, keyStore: InMemoryKeyStore())
    }

    func testANewInstallIsDark() {
        XCTAssertEqual(store(freshDefaults()).appearance, .dark)
        XCTAssertEqual(AppAppearance.allCases, [.dark, .light, .system])
    }

    /// An install from before the setting existed has other choices saved and no appearance: dark.
    func testAnExistingInstallWithNoChoiceIsDark() {
        let defaults = freshDefaults()
        defaults.set("http://100.64.0.10:4477", forKey: "hubURL")
        defaults.set("ios-phone", forKey: "identityName")
        defaults.set(false, forKey: "textSizeUsesSystem")
        defaults.set(1, forKey: "textSizeStep")
        let settings = store(defaults)
        XCTAssertEqual(settings.appearance, .dark)
        XCTAssertNil(defaults.object(forKey: "appearance"), "reading the default saves nothing")
        XCTAssertEqual(settings.textSizeStep, 1, "the other choices are untouched")
    }

    func testChoiceIsSavedAsItChangesAndSurvivesARelaunch() {
        let defaults = freshDefaults()
        let first = store(defaults)
        for choice in [AppAppearance.light, .system, .dark, .system] {
            first.appearance = choice
            XCTAssertEqual(defaults.string(forKey: "appearance"), choice.rawValue)
            XCTAssertEqual(store(defaults).appearance, choice)
        }
    }

    func testAnUnknownSavedValueLoadsDark() {
        let defaults = freshDefaults()
        defaults.set("sepia", forKey: "appearance")
        XCTAssertEqual(store(defaults).appearance, .dark)
    }
}
