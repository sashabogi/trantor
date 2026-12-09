import SwiftUI

/// The in-app text size: a step from two below to two above the system text size.
public enum AppTextSize {
    public static let steps: ClosedRange<Int> = -2...2

    public static func clampedStep(_ step: Int) -> Int { min(steps.upperBound, max(steps.lowerBound, step)) }

    /// The size the app draws at: the system size, or the system size moved by `step` and held inside
    /// the Dynamic Type range.
    public static func resolved(system: DynamicTypeSize, usesSystem: Bool, step: Int) -> DynamicTypeSize {
        guard !usesSystem else { return system }
        let all = DynamicTypeSize.allCases
        guard let index = all.firstIndex(of: system) else { return system }
        return all[min(all.count - 1, max(0, index + clampedStep(step)))]
    }
}

public extension View {
    /// Draws this view at the system text size moved by `step` (-2...2), or at the system size itself.
    func appTextSize(usesSystem: Bool, step: Int) -> some View {
        modifier(AppTextSizeModifier(usesSystem: usesSystem, step: step))
    }
}

private struct SystemTypeSizeKey: EnvironmentKey { static let defaultValue: DynamicTypeSize? = nil }

extension EnvironmentValues {
    /// The system text size as the outermost `appTextSize` saw it, so a nested one offsets from the
    /// same base instead of stacking.
    var trantorSystemTypeSize: DynamicTypeSize? {
        get { self[SystemTypeSizeKey.self] }
        set { self[SystemTypeSizeKey.self] = newValue }
    }
}

struct AppTextSizeModifier: ViewModifier {
    let usesSystem: Bool
    let step: Int
    @Environment(\.dynamicTypeSize) private var current
    @Environment(\.trantorSystemTypeSize) private var recorded

    func body(content: Content) -> some View {
        let system = recorded ?? current
        content
            .dynamicTypeSize(AppTextSize.resolved(system: system, usesSystem: usesSystem, step: step))
            .environment(\.trantorSystemTypeSize, system)
    }
}
