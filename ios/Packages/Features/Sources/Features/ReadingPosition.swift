import SwiftUI
import UIKit

extension View {
    /// Marks a list row so its scroll view keeps it where the reader left it.
    ///
    /// When rows arrive above a reader who has scrolled down, the scroll view moves by exactly the
    /// height that arrived, so the row being read stays under the eye. A reader at the top sees the
    /// new rows arrive, as before.
    func readingRow<ID: Hashable>(_ id: ID) -> some View {
        background(alignment: .topLeading) {
            ReadingRowProbe(id: AnyHashable(id)).frame(width: 1, height: 1)
                .allowsHitTesting(false).accessibilityHidden(true)
        }
    }
}

extension View {
    /// Tells whether the scroll view this view sits in rests at its top, when that changes.
    func onReaderAtTop(_ change: @escaping @MainActor (Bool) -> Void) -> some View {
        background(alignment: .topLeading) {
            ReaderTopProbe(change: change).frame(width: 1, height: 1)
                .allowsHitTesting(false).accessibilityHidden(true)
        }
    }
}

private struct ReaderTopProbe: UIViewRepresentable {
    let change: @MainActor (Bool) -> Void

    func makeUIView(context: Context) -> ReaderTopView { ReaderTopView() }
    func updateUIView(_ view: ReaderTopView, context: Context) { view.change = change }
}

final class ReaderTopView: UIView {
    var change: (@MainActor (Bool) -> Void)?
    private var observation: NSKeyValueObservation?
    private var atTop: Bool?

    override init(frame: CGRect) {
        super.init(frame: frame)
        isUserInteractionEnabled = false
        isAccessibilityElement = false
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError("not used") }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        observation = nil
        guard window != nil else { return }
        DispatchQueue.main.async { [weak self] in self?.join() }
    }

    private func join() {
        var ancestor = superview
        while let view = ancestor {
            if let scroll = view as? UIScrollView {
                observation = scroll.observe(\.contentOffset, options: [.initial]) { [weak self] scroll, _ in
                    MainActor.assumeIsolated { self?.read(scroll) }
                }
                return
            }
            ancestor = view.superview
        }
    }

    private func read(_ scroll: UIScrollView) {
        let now = scroll.contentOffset.y + scroll.adjustedContentInset.top <= 1
        guard now != atTop else { return }
        atTop = now
        // The offset changes inside layout; the view hears of it once layout is over.
        DispatchQueue.main.async { [weak self] in self?.change?(now) }
    }
}

private struct ReadingRowProbe: UIViewRepresentable {
    let id: AnyHashable

    func makeUIView(context: Context) -> ReadingProbeView { ReadingProbeView() }
    func updateUIView(_ view: ReadingProbeView, context: Context) { view.rowID = id }
}

final class ReadingProbeView: UIView {
    var rowID: AnyHashable?

    override init(frame: CGRect) {
        super.init(frame: frame)
        isUserInteractionEnabled = false
        isAccessibilityElement = false
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError("not used") }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        guard window != nil else { return }
        // The row is placed in its scroll view after it joins the window.
        DispatchQueue.main.async { [weak self] in self?.join() }
    }

    private func join() {
        var ancestor = superview
        while let view = ancestor {
            if let scroll = view as? UIScrollView { ReadingPositionKeeper.keeper(for: scroll).add(self); return }
            ancestor = view.superview
        }
    }
}

/// Holds the rows a reader can see and, when the content above them grows or shrinks while the
/// reader is at rest away from the top, moves the scroll view by the same amount.
@MainActor
final class ReadingPositionKeeper: NSObject {
    private static var key: UInt8 = 0

    static func keeper(for scroll: UIScrollView) -> ReadingPositionKeeper {
        if let keeper = objc_getAssociatedObject(scroll, &key) as? ReadingPositionKeeper { return keeper }
        let keeper = ReadingPositionKeeper(scroll)
        objc_setAssociatedObject(scroll, &key, keeper, .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
        return keeper
    }

    /// How far to move so the first held row that is still present stays where it was.
    /// Nil at the top of the list, when no held row survives, and when the scroll view has already
    /// moved by what arrived (`scrolled` is how far it moved on its own since the rows were held).
    static func correction(held: [AnyHashable: CGFloat], now: [AnyHashable: CGFloat], distanceFromTop: CGFloat,
                           scrolled: CGFloat = 0) -> CGFloat? {
        guard distanceFromTop > 1 else { return nil }
        guard let anchor = held.filter({ now[$0.key] != nil }).min(by: { $0.value < $1.value }),
              let position = now[anchor.key] else { return nil }
        let arrived = position - anchor.value
        guard abs(arrived) > 0.5 else { return nil }
        let delta = arrived - scrolled
        return abs(delta) > 0.5 ? delta : nil
    }

    private weak var scroll: UIScrollView?
    private let probes = NSHashTable<ReadingProbeView>.weakObjects()
    private var held: [AnyHashable: CGFloat] = [:]
    private var heldOffset: CGFloat = 0
    private var heldDistance: CGFloat = 0
    private var observations: [NSKeyValueObservation] = []
    private var correcting = false
    private var queued = false

    private init(_ scroll: UIScrollView) {
        self.scroll = scroll
        super.init()
        observations = [
            scroll.observe(\.contentSize) { [weak self] _, _ in
                MainActor.assumeIsolated { self?.syncSoon() }
            },
            scroll.observe(\.contentOffset) { [weak self] _, _ in
                MainActor.assumeIsolated { self?.scrolled() }
            },
        ]
    }

    func add(_ probe: ReadingProbeView) {
        probes.add(probe)
        syncSoon()
    }

    /// Rows are compared once layout has settled: while it is in progress the content size, the
    /// offset and the rows change one after another, and a row read between them is in the wrong place.
    private func syncSoon() {
        guard !queued else { return }
        queued = true
        DispatchQueue.main.async { [weak self] in
            self?.queued = false
            self?.sync()
        }
    }

    private func positions(in scroll: UIScrollView) -> [AnyHashable: CGFloat] {
        var rows: [AnyHashable: CGFloat] = [:]
        for probe in probes.allObjects where probe.window != nil {
            // The scroll view's bounds begin at its content offset, so this is the row's place in the content.
            if let id = probe.rowID { rows[id] = probe.convert(CGPoint.zero, to: scroll).y }
        }
        return rows
    }

    private func moving(_ scroll: UIScrollView) -> Bool {
        scroll.isTracking || scroll.isDragging || scroll.isDecelerating
    }

    private func sync() {
        guard let scroll, scroll.window != nil, !correcting else { return }
        scroll.layoutIfNeeded()
        let now = positions(in: scroll)
        if !moving(scroll), let delta = Self.correction(held: held, now: now, distanceFromTop: heldDistance,
                                                         scrolled: scroll.contentOffset.y - heldOffset) {
            let inset = scroll.adjustedContentInset
            let lowest = max(-inset.top, scroll.contentSize.height - scroll.bounds.height + inset.bottom)
            correcting = true
            scroll.contentOffset.y = max(-inset.top, min(scroll.contentOffset.y + delta, lowest))
            correcting = false
        }
        hold(now, in: scroll)
    }

    /// The reader's own scrolling is followed as it happens; any other change of offset waits for layout.
    private func scrolled() {
        guard let scroll, scroll.window != nil, !correcting else { return }
        if moving(scroll) { hold(positions(in: scroll), in: scroll) } else { syncSoon() }
    }

    /// Rows at or below the top edge of what the reader sees; all rows when none is.
    private func hold(_ rows: [AnyHashable: CGFloat], in scroll: UIScrollView) {
        let top = scroll.contentOffset.y + scroll.adjustedContentInset.top
        let visible = rows.filter { $0.value >= top - 1 }
        held = visible.isEmpty ? rows : visible
        heldOffset = scroll.contentOffset.y
        heldDistance = top
    }
}
