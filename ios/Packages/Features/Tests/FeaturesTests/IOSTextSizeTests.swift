import HubClient
import SwiftUI
import TrantorDesign
import TrantorStore
import XCTest
@testable import Features

/// The Text size panel in Settings: the slider writes each step as it moves and the text follows.
@MainActor
final class IOSTextSizeTests: XCTestCase {
    private func settings() -> SettingsStore {
        SettingsStore(defaults: UserDefaults(suiteName: "text-size-ui-\(UUID().uuidString)")!, keyStore: InMemoryKeyStore())
    }

    func testStepNames() {
        XCTAssertEqual((-2...2).map(TextSizeSettings.name(forStep:)), ["Smaller", "Small", "Default", "Large", "Larger"])
        XCTAssertEqual(TextSizeSettings.name(forStep: 9), "Larger")
        XCTAssertEqual(TextSizeSettings.name(forStep: -9), "Smaller")
    }

    /// Every value the slider reports mid-drag lands in the store at once, rounded to a step and held
    /// inside the range; nothing waits for the finger to lift.
    func testSliderWritesEachStepAsItMoves() {
        let store = settings()
        store.textSizeUsesSystem = false
        let slider = TextSizeSettings.sliderValue(store)
        XCTAssertEqual(slider.wrappedValue, 0)
        var seen: [Int] = []
        for value in [0.2, 0.6, 1.0, 1.4, 1.7, 2.0, 0.4, -0.8, -1.6, -2.0] {
            slider.wrappedValue = value
            seen.append(store.textSizeStep)
        }
        XCTAssertEqual(seen, [0, 1, 1, 1, 2, 2, 0, -1, -2, -2])
        slider.wrappedValue = 11
        XCTAssertEqual(store.textSizeStep, 2)
        XCTAssertEqual(slider.wrappedValue, 2)
    }

    /// The same hosted panel, never rebuilt: moving the step changes the size its text is drawn at, and
    /// following the system size puts it back.
    func testPanelTextFollowsTheStepWhileShown() {
        Fonts.register()
        let store = settings()
        store.textSizeUsesSystem = false
        let host = UIHostingController(rootView: TextSizeHost(settings: store))
        let window = TestWindow.make()
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer { window.isHidden = true }
        func height() -> CGFloat {
            host.view.setNeedsLayout(); host.view.layoutIfNeeded()
            RunLoop.main.run(until: Date().addingTimeInterval(0.05))
            return host.sizeThatFits(in: CGSize(width: 340, height: 10_000)).height
        }
        let base = height()
        var heights: [Int: CGFloat] = [0: base]
        for step in [1, 2, -2] {
            TextSizeSettings.sliderValue(store).wrappedValue = Double(step)
            heights[step] = height()
        }
        XCTAssertGreaterThan(heights[1]!, base, "one step up is larger")
        XCTAssertGreaterThan(heights[2]!, heights[1]!, "two steps up is larger again")
        XCTAssertLessThan(heights[-2]!, base, "two steps down is smaller")
        store.textSizeStep = 2
        let custom = height()
        store.textSizeUsesSystem = true
        XCTAssertLessThan(height(), custom, "following the system size drops the offset")
    }

    func testSettingsDrawsTheTextSizePanelAtDefaultAndAX3() {
        Fonts.register()
        for type in [DynamicTypeSize.large, .accessibility3] {
            let store = settings()
            store.textSizeUsesSystem = false
            let host = UIHostingController(rootView: TextSizeSettings(settings: store).dynamicTypeSize(type).frame(width: 340))
            let size = host.sizeThatFits(in: CGSize(width: 340, height: 10_000))
            XCTAssertLessThanOrEqual(size.width, 340.5, "\(type)")
            XCTAssertGreaterThan(size.height, 200, "\(type) draws the switch, slider, preview and note")
        }
    }
}

private struct TextSizeHost: View {
    let settings: SettingsStore
    var body: some View {
        TextSizeSettings(settings: settings)
            .appTextSize(usesSystem: settings.textSizeUsesSystem, step: settings.textSizeStep)
            .dynamicTypeSize(.large)
            .frame(width: 340)
    }
}
