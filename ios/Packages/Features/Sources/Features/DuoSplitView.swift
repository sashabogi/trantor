import SwiftUI
import TrantorDesign
import UIKit

private struct DuoTypingKey: EnvironmentKey { static let defaultValue = false }
private struct DuoCompactPortraitKey: EnvironmentKey { static let defaultValue = false }
private struct DuoComposingKey: EnvironmentKey { static let defaultValue: Binding<Bool>? = nil }
private struct DuoPaneKey: EnvironmentKey { static let defaultValue = false }

extension EnvironmentValues {
    // A pane leaves the wash to its screen so the gradient runs once across the fold (#12319).
    var duoPane: Bool {
        get { self[DuoPaneKey.self] }
        set { self[DuoPaneKey.self] = newValue }
    }
    var duoComposing: Binding<Bool>? {
        get { self[DuoComposingKey.self] }
        set { self[DuoComposingKey.self] = newValue }
    }
    var duoTyping: Bool {
        get { self[DuoTypingKey.self] }
        set { self[DuoTypingKey.self] = newValue }
    }
    var duoCompactPortrait: Bool {
        get { self[DuoCompactPortraitKey.self] }
        set { self[DuoCompactPortraitKey.self] = newValue }
    }
}

/// System arrangement owns the fold and keyboard safe area.
struct DuoSplitView<Leading: View, Detail: View>: View {
    @ViewBuilder var leading: () -> Leading
    @ViewBuilder var detail: () -> Detail

    var body: some View {
        Group {
            if #available(iOS 27.1, *) {
                ArrangementView {
                    leading()
                } secondary: {
                    detail()
                }
                .arrangementViewStyle(.split)
            } else {
                HStack(alignment: .top, spacing: 0) {
                    leading().frame(maxWidth: .infinity)
                    detail().frame(maxWidth: .infinity)
                }
            }
        }
        .environment(\.duoPane, true)
    }
}
