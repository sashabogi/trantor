import SwiftUI
import UIKit

/// UIKit chrome (navigation bar, tab bar, lists) in Palette A. Bars are system chrome: the only place
/// translucency remains, on the adaptive chrome material over `navGlass` / `tabGlass`. Every colour is
/// a dynamic token, so the chrome follows the appearance the window is drawn in. Call once at launch.
@MainActor
public enum Appearance {
    public static func install() {
        Fonts.register()

        let nav = UINavigationBarAppearance()
        nav.configureWithTransparentBackground()
        nav.backgroundEffect = UIBlurEffect(style: .systemChromeMaterial)
        nav.backgroundColor = Tokens.navGlass.uiColor
        nav.shadowColor = Tokens.separator.uiColor
        nav.titleTextAttributes = [.foregroundColor: Tokens.text.uiColor,
                                   .font: UIFont(name: "Geist-SemiBold", size: 17) ?? .systemFont(ofSize: 17, weight: .semibold)]
        nav.largeTitleTextAttributes = [.foregroundColor: Tokens.text.uiColor,
                                        .font: UIFont(name: "Geist-SemiBold", size: 30) ?? .systemFont(ofSize: 30, weight: .semibold),
                                        .kern: -0.4]
        let scrolled = UINavigationBarAppearance()
        scrolled.configureWithTransparentBackground()
        scrolled.backgroundColor = .clear
        scrolled.titleTextAttributes = nav.titleTextAttributes
        scrolled.largeTitleTextAttributes = nav.largeTitleTextAttributes
        UINavigationBar.appearance().standardAppearance = nav
        UINavigationBar.appearance().compactAppearance = nav
        UINavigationBar.appearance().scrollEdgeAppearance = scrolled
        UINavigationBar.appearance().tintColor = Tokens.accentText.uiColor

        let tab = UITabBarAppearance()
        tab.configureWithTransparentBackground()
        tab.backgroundEffect = UIBlurEffect(style: .systemChromeMaterial)
        tab.backgroundColor = Tokens.tabGlass.uiColor
        tab.shadowColor = Tokens.separator.uiColor
        let item = UITabBarItemAppearance()
        let label = UIFont(name: "Geist-Medium", size: 10.5) ?? .systemFont(ofSize: 10.5, weight: .medium)
        item.normal.iconColor = Tokens.muted.uiColor
        item.normal.titleTextAttributes = [.foregroundColor: Tokens.muted.uiColor, .font: label]
        item.selected.iconColor = Tokens.accentText.uiColor
        item.selected.titleTextAttributes = [.foregroundColor: Tokens.accentText.uiColor, .font: label]
        item.normal.badgeBackgroundColor = Tokens.badgeFill.uiColor
        item.normal.badgeTextAttributes = [.foregroundColor: Tokens.badgeInk.uiColor,
                                           .font: UIFont(name: "JetBrainsMono-SemiBold", size: 10) ?? .systemFont(ofSize: 10)]
        tab.stackedLayoutAppearance = item
        tab.inlineLayoutAppearance = item
        tab.compactInlineLayoutAppearance = item
        UITabBar.appearance().standardAppearance = tab
        UITabBar.appearance().scrollEdgeAppearance = tab

        UITableView.appearance().backgroundColor = .clear
        UICollectionView.appearance().backgroundColor = .clear
        UIRefreshControl.appearance().tintColor = Tokens.accentText.uiColor
        UISegmentedControl.appearance().backgroundColor = Tokens.segTrack.uiColor
        UISegmentedControl.appearance().selectedSegmentTintColor = Tokens.segPill.uiColor
        UISegmentedControl.appearance().setTitleTextAttributes([.foregroundColor: Tokens.segPillInk.uiColor], for: .selected)
        UISegmentedControl.appearance().setTitleTextAttributes([.foregroundColor: Tokens.text2.uiColor], for: .normal)
        UISwitch.appearance().onTintColor = Tokens.accentSolid.uiColor
    }
}

extension View {
    /// Applies Palette A to a whole window: ultraviolet action tint, Geist body text. The appearance
    /// (dark, light or the phone's) is set once at the root with `trantorAppearance`.
    public func trantorTheme() -> some View {
        self.tint(Palette.accentText)
            .font(.tBody)
            .foregroundStyle(Palette.text)
    }
}

extension View {
    /// Draws the whole window in `scheme`, or in the phone's appearance when nil. Applied once at the
    /// app root: the window itself is switched, so sheets, alerts, the tab bar and the navigation bar
    /// follow with the content and change the moment the setting does.
    public func trantorAppearance(_ scheme: ColorScheme?) -> some View {
        self.preferredColorScheme(scheme)
            .background(WindowAppearance(style: WindowAppearance.style(for: scheme)).frame(width: 0, height: 0)
                .accessibilityHidden(true))
    }
}

/// Sets the appearance on the window this view lands in. `preferredColorScheme` alone reaches the root
/// presentation; a sheet already on screen keeps the appearance it was presented in.
struct WindowAppearance: UIViewRepresentable {
    let style: UIUserInterfaceStyle

    static func style(for scheme: ColorScheme?) -> UIUserInterfaceStyle {
        switch scheme {
        case .dark: return .dark
        case .light: return .light
        default: return .unspecified
        }
    }

    func makeUIView(context: Context) -> Probe { Probe(style: style) }
    func updateUIView(_ view: Probe, context: Context) { view.style = style }

    final class Probe: UIView {
        var style: UIUserInterfaceStyle { didSet { apply() } }

        init(style: UIUserInterfaceStyle) {
            self.style = style
            super.init(frame: .zero)
            isUserInteractionEnabled = false
        }

        @available(*, unavailable) required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

        override func didMoveToWindow() {
            super.didMoveToWindow()
            apply()
        }

        private func apply() {
            guard let window, window.overrideUserInterfaceStyle != style else { return }
            window.overrideUserInterfaceStyle = style
        }
    }
}
