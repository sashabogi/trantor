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

/// Read the physical division even when flat. Keyboard and system bar insets
/// can change the content aspect ratio without changing the display pose.
enum DuoPose: Equatable {
    case single, landscape, portrait, halfFold

    static func read(_ proxy: GeometryProxy) -> Self {
        if #available(iOS 27.1, *),
           let division = proxy.reservedRegions(kind: .division, options: .includeInactive,
                                                 layoutDirectionBehavior: .fixed).first {
            if division.frame.width > division.frame.height { return .portrait }
            return division.isActive ? .halfFold : .landscape
        }
        return .single
    }
}

extension View {
    func conversationPane(glow: Color = Palette.accentText) -> some View {
        let shape = RoundedRectangle(cornerRadius: Radius.card)
        return frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(Palette.panel)
            .clipShape(shape)
            .overlay(shape.strokeBorder(Palette.accentText.opacity(0.25)))
            .padding(Space.sm)
            .background(LinearGradient(colors: [glow.opacity(0.14), .clear, Palette.accentSolid.opacity(0.1)],
                                       startPoint: .topLeading, endPoint: .bottomTrailing))
            .background(Palette.bg)
    }
}
