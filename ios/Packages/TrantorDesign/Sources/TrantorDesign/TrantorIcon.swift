import SwiftUI
import UIKit

/// The app's own glyphs: the desktop's outline icons, drawn at a 2-unit stroke in a 24-unit box with
/// round caps and joins. There is no filled variant; a selected tab or button is shown by its tint.
/// Geometry is from Lucide (ISC), see `Licenses/ISC-Lucide.txt`.
public enum TrantorIcon: String, CaseIterable, Sendable {
    case now, projects, fleet, activity, board, crew, account, settings, expand, back, search, add, send, photo
    case machines, cost, events, messages, filter, close, more, check, square, checkSquare, warning
    case message, hold, gate, proposal
}

/// One drawn piece of an icon, in the 24-unit box.
enum IconElement: Sendable {
    case path(String)
    case rect(x: CGFloat, y: CGFloat, width: CGFloat, height: CGFloat, radius: CGFloat)
    case circle(x: CGFloat, y: CGFloat, radius: CGFloat)
}

extension TrantorIcon {
    static let box = CGRect(x: 0, y: 0, width: 24, height: 24)
    static let strokeWidth: CGFloat = 2

    /// The Lucide icon this glyph is.
    var lucideName: String {
        switch self {
        case .now: return "inbox"
        case .projects: return "folder-open"
        case .fleet: return "bot"
        case .activity: return "rss"
        case .board: return "columns-3"
        case .crew: return "users"
        case .account: return "circle-user"
        case .settings: return "settings"
        case .expand: return "maximize-2"
        case .back: return "chevron-left"
        case .search: return "search"
        case .add: return "plus"
        case .send: return "arrow-up"
        case .photo: return "image"
        case .machines: return "server"
        case .cost: return "gauge"
        case .events: return "rss"
        case .messages: return "messages-square"
        case .filter: return "list-filter"
        case .close: return "x"
        case .more: return "ellipsis"
        case .check: return "check"
        case .square: return "square"
        case .checkSquare: return "square-check"
        case .warning: return "triangle-alert"
        case .message: return "message-square"
        case .hold: return "hand"
        case .gate: return "shield-check"
        case .proposal: return "file-plus"
        }
    }

    var elements: [IconElement] {
        switch self {
        case .now:
            return [.path("M22 12 16 12 14 15 10 15 8 12 2 12"),
                    .path("M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z")]
        case .projects:
            return [.path("m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2")]
        case .fleet:
            return [.path("M12 8V4H8"), .rect(x: 4, y: 8, width: 16, height: 12, radius: 2),
                    .path("M2 14h2"), .path("M20 14h2"), .path("M15 13v2"), .path("M9 13v2")]
        case .activity:
            return [.path("M4 11a9 9 0 0 1 9 9"), .path("M4 4a16 16 0 0 1 16 16"), .circle(x: 5, y: 19, radius: 1)]
        case .board:
            return [.rect(x: 3, y: 3, width: 18, height: 18, radius: 2), .path("M9 3v18"), .path("M15 3v18")]
        case .crew:
            return [.path("M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"), .path("M16 3.128a4 4 0 0 1 0 7.744"),
                    .path("M22 21v-2a4 4 0 0 0-3-3.87"), .circle(x: 9, y: 7, radius: 4)]
        case .account:
            return [.circle(x: 12, y: 12, radius: 10), .circle(x: 12, y: 10, radius: 3),
                    .path("M7 20.662V19a2 2 0 0 1 2-2h6a2 2 0 0 1 2 2v1.662")]
        case .settings:
            return [.path("M9.671 4.136a2.34 2.34 0 0 1 4.659 0 2.34 2.34 0 0 0 3.319 1.915 2.34 2.34 0 0 1 2.33 4.033 2.34 2.34 0 0 0 0 3.831 2.34 2.34 0 0 1-2.33 4.033 2.34 2.34 0 0 0-3.319 1.915 2.34 2.34 0 0 1-4.659 0 2.34 2.34 0 0 0-3.32-1.915 2.34 2.34 0 0 1-2.33-4.033 2.34 2.34 0 0 0 0-3.831A2.34 2.34 0 0 1 6.35 6.051a2.34 2.34 0 0 0 3.319-1.915"), .circle(x: 12, y: 12, radius: 3)]
        case .expand:
            return [.path("M15 3h6v6"), .path("m21 3-7 7"), .path("m3 21 7-7"), .path("M9 21H3v-6")]
        case .back:
            return [.path("m15 18-6-6 6-6")]
        case .search:
            return [.path("m21 21-4.34-4.34"), .circle(x: 11, y: 11, radius: 8)]
        case .add:
            return [.path("M5 12h14"), .path("M12 5v14")]
        case .send:
            return [.path("m5 12 7-7 7 7"), .path("M12 19V5")]
        case .photo:
            return [.rect(x: 3, y: 3, width: 18, height: 18, radius: 2), .circle(x: 9, y: 9, radius: 2),
                    .path("m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21")]
        case .machines:
            return [.rect(x: 2, y: 2, width: 20, height: 8, radius: 2), .rect(x: 2, y: 14, width: 20, height: 8, radius: 2),
                    .path("M6 6h.01"), .path("M6 18h.01")]
        case .cost:
            return [.path("m12 14 4-4"), .path("M3.34 19a10 10 0 1 1 17.32 0")]
        case .events:
            return TrantorIcon.activity.elements
        case .messages:
            return [.path("M14 9a2 2 0 0 1-2 2H6l-4 4V4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2z"),
                    .path("M18 9h2a2 2 0 0 1 2 2v11l-4-4h-6a2 2 0 0 1-2-2v-1")]
        case .filter:
            return [.path("M3 6h18"), .path("M7 12h10"), .path("M10 18h4")]
        case .close:
            return [.path("M18 6 6 18"), .path("m6 6 12 12")]
        case .more:
            return [.circle(x: 12, y: 12, radius: 1), .circle(x: 19, y: 12, radius: 1), .circle(x: 5, y: 12, radius: 1)]
        case .check:
            return [.path("M20 6 9 17l-5-5")]
        case .square:
            return [.rect(x: 3, y: 3, width: 18, height: 18, radius: 2)]
        case .checkSquare:
            return [.rect(x: 3, y: 3, width: 18, height: 18, radius: 2), .path("m9 12 2 2 4-4")]
        case .warning:
            return [.path("m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"),
                    .path("M12 9v4"), .path("M12 17h.01")]
        case .message:
            return [.path("M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z")]
        case .hold:
            return [.path("M18 11V6a2 2 0 0 0-2-2a2 2 0 0 0-2 2"), .path("M14 10V4a2 2 0 0 0-2-2a2 2 0 0 0-2 2v2"),
                    .path("M10 10.5V6a2 2 0 0 0-2-2a2 2 0 0 0-2 2v8"),
                    .path("M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15")]
        case .gate:
            return [.path("M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"),
                    .path("m9 12 2 2 4-4")]
        case .proposal:
            return [.path("M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"),
                    .path("M14 2v4a2 2 0 0 0 2 2h4"), .path("M9 15h6"), .path("M12 18v-6")]
        }
    }

    /// The icon's centre lines in the 24-unit box. Stroke it; never fill it.
    var outline: Path {
        var path = Path()
        for element in elements {
            switch element {
            case .path(let data):
                path.addPath(SVGPath.parse(data))
            case .rect(let x, let y, let width, let height, let radius):
                path.addRoundedRect(in: CGRect(x: x, y: y, width: width, height: height),
                                    cornerSize: CGSize(width: radius, height: radius), style: .circular)
            case .circle(let x, let y, let radius):
                path.addEllipse(in: CGRect(x: x - radius, y: y - radius, width: radius * 2, height: radius * 2))
            }
        }
        return path
    }

    /// A template image of the outline, `side` points square.
    func image(side: CGFloat = 24) -> UIImage {
        let format = UIGraphicsImageRendererFormat()
        format.scale = 3
        format.opaque = false
        let outline = self.outline.cgPath
        let scale = side / Self.box.width
        let image = UIGraphicsImageRenderer(size: CGSize(width: side, height: side), format: format).image { renderer in
            let context = renderer.cgContext
            context.scaleBy(x: scale, y: scale)
            context.addPath(outline)
            context.setLineWidth(Self.strokeWidth)
            context.setLineCap(.round)
            context.setLineJoin(.round)
            context.setStrokeColor(UIColor.black.cgColor)
            context.strokePath()
        }
        return image.withRenderingMode(.alwaysTemplate)
    }
}

/// The outline as a shape that scales to its frame, for an icon inside a screen rather than a bar:
/// `TrantorIconShape(.search).frame(width: 20, height: 20)`.
public struct TrantorIconShape: View {
    let icon: TrantorIcon

    public init(_ icon: TrantorIcon) { self.icon = icon }

    public var body: some View {
        GeometryReader { geometry in
            let scale = min(geometry.size.width, geometry.size.height) / TrantorIcon.box.width
            icon.outline
                .applying(CGAffineTransform(scaleX: scale, y: scale))
                .stroke(style: StrokeStyle(lineWidth: TrantorIcon.strokeWidth * scale, lineCap: .round, lineJoin: .round))
                .frame(width: TrantorIcon.box.width * scale, height: TrantorIcon.box.height * scale)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .aspectRatio(1, contentMode: .fit)
        .accessibilityHidden(true)
    }
}

private final class IconImages: @unchecked Sendable {
    static let shared = IconImages()
    private let lock = NSLock()
    private var images: [TrantorIcon: UIImage] = [:]

    func image(_ icon: TrantorIcon) -> UIImage {
        lock.lock(); defer { lock.unlock() }
        if let made = images[icon] { return made }
        let made = icon.image()
        images[icon] = made
        return made
    }
}

public extension Image {
    /// A 24pt template image of the outline icon, for tab items, toolbar buttons and labels. It takes
    /// the tint or foreground style of where it is drawn.
    static func trantor(_ icon: TrantorIcon) -> Image {
        Image(uiImage: IconImages.shared.image(icon)).renderingMode(.template)
    }
}
