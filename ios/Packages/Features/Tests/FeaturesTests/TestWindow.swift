import UIKit

/// A window for tests that render real SwiftUI. A hosted run has a UIWindowScene; the hostless package
/// run does not, so it falls back to a scene-less window on the main screen, which draws the same way.
@MainActor
enum TestWindow {
    static var scene: UIWindowScene? { UIApplication.shared.connectedScenes.first as? UIWindowScene }

    static var bounds: CGRect { scene?.screen.bounds ?? UIScreen.main.bounds }

    static func make() -> UIWindow {
        let window = scene.map { UIWindow(windowScene: $0) } ?? UIWindow(frame: UIScreen.main.bounds)
        window.frame = bounds
        return window
    }

    static var keyWindow: UIWindow? { scene?.windows.first(where: \.isKeyWindow) }
}
