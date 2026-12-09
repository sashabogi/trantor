import HubClient
import XCTest
@testable import TrantorStore

@MainActor
final class TextSizeSettingsTests: XCTestCase {
    private func freshDefaults() -> UserDefaults { UserDefaults(suiteName: "text-size-\(UUID().uuidString)")! }
    private func store(_ defaults: UserDefaults) -> SettingsStore {
        SettingsStore(defaults: defaults, keyStore: InMemoryKeyStore())
    }

    func testDefaultsFollowTheSystemSize() {
        let settings = store(freshDefaults())
        XCTAssertTrue(settings.textSizeUsesSystem)
        XCTAssertEqual(settings.textSizeStep, 0)
        XCTAssertEqual(SettingsStore.textSizeSteps, -2...2)
    }

    func testStepIsHeldInsideItsRange() {
        XCTAssertEqual([-9, -3, -2, -1, 0, 1, 2, 3, 40].map(SettingsStore.clampTextSizeStep), [-2, -2, -2, -1, 0, 1, 2, 2, 2])
        let defaults = freshDefaults()
        let settings = store(defaults)
        settings.textSizeStep = 5
        XCTAssertEqual(settings.textSizeStep, 2)
        XCTAssertEqual(defaults.integer(forKey: "textSizeStep"), 2, "the held value is what is saved")
        settings.textSizeStep = -7
        XCTAssertEqual(settings.textSizeStep, -2)
        XCTAssertEqual(defaults.integer(forKey: "textSizeStep"), -2)
        settings.textSizeStep = 1
        XCTAssertEqual(settings.textSizeStep, 1)
    }

    func testChoiceSurvivesARelaunch() {
        let defaults = freshDefaults()
        let first = store(defaults)
        first.textSizeUsesSystem = false
        first.textSizeStep = -1
        let second = store(defaults)
        XCTAssertFalse(second.textSizeUsesSystem)
        XCTAssertEqual(second.textSizeStep, -1)
        second.textSizeUsesSystem = true
        XCTAssertTrue(store(defaults).textSizeUsesSystem)
        XCTAssertEqual(store(defaults).textSizeStep, -1, "the step is kept while the system size is followed")
    }

    func testASavedStepOutsideTheRangeLoadsHeld() {
        let defaults = freshDefaults()
        defaults.set(7, forKey: "textSizeStep")
        XCTAssertEqual(store(defaults).textSizeStep, 2)
        defaults.set(-7, forKey: "textSizeStep")
        XCTAssertEqual(store(defaults).textSizeStep, -2)
    }
}
