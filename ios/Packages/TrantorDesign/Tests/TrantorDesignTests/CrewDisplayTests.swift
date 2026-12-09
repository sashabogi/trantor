import SwiftUI
import UIKit
import XCTest
@testable import TrantorDesign

/// The live astronaut head, the crew strip, the crew stage and the in-app text size.
final class CrewDisplayTests: XCTestCase {
    private let crew = [
        CrewSeatDisplay(id: "claude-5:demo", name: "claude-5", vendor: "claude-5:demo", state: .working, cardLine: "#12 · Shell"),
        CrewSeatDisplay(id: "codex-15:demo", name: "codex-15", vendor: "codex-15:demo", state: .waiting, cardLine: "#12 · Now"),
        CrewSeatDisplay(id: "kimi-2:demo", name: "kimi-2", vendor: "kimi-2:demo", state: .blocked, cardLine: "#13 · Needs a ruling on the lane order"),
        CrewSeatDisplay(id: "codex-16:demo", name: "codex-16", vendor: "codex-16:demo", state: .ready),
        CrewSeatDisplay(id: "glm-1:demo", name: "glm-1", vendor: "glm-1:demo", state: .offline),
    ]

    /// A real crew: nine seats, out of order, three of them working.
    private let nine = [
        CrewSeatDisplay(id: "codex-10:demo", name: "codex-10", vendor: "codex-10:demo", state: .ready),
        CrewSeatDisplay(id: "codex-11:demo", name: "codex-11", vendor: "codex-11:demo", state: .working, cardLine: "#41 · Hub authorization"),
        CrewSeatDisplay(id: "codex-15:demo", name: "codex-15", vendor: "codex-15:demo", state: .working, cardLine: "#42 · Chat"),
        CrewSeatDisplay(id: "codex-16:demo", name: "codex-16", vendor: "codex-16:demo", state: .ready),
        CrewSeatDisplay(id: "codex-17:demo", name: "codex-17", vendor: "codex-17:demo", state: .ready),
        CrewSeatDisplay(id: "codex-9:demo", name: "codex-9", vendor: "codex-9:demo", state: .blocked, cardLine: "#43 · Needs a ruling"),
        CrewSeatDisplay(id: "glm-1:demo", name: "glm-1", vendor: "glm-1:demo", state: .offline),
        CrewSeatDisplay(id: "kimi-10:demo", name: "kimi-10", vendor: "kimi-10:demo", state: .working, cardLine: "#44 · Board"),
        CrewSeatDisplay(id: "kimi-11:demo", name: "kimi-11", vendor: "kimi-11:demo", state: .waiting),
    ]
    /// Nobody working: six ready seats and one offline.
    private let quiet = (0..<6).map { CrewSeatDisplay(id: "r\($0)", name: "codex-\($0)", vendor: "codex", state: .ready) }
        + [CrewSeatDisplay(id: "off", name: "glm-1", vendor: "glm", state: .offline)]
    private let longTitle = "Hub authorization: a key scoped to one project can act hub-wide, so every route "
        + "checks the project of the card it touches before writing it."

    // MARK: Motion

    func testLoopsRunUnderTwoSeconds() {
        for state in SeatDisplayState.allCases {
            if let period = AstronautMotion.period(for: state) {
                XCTAssertLessThan(period, 2, "\(state)")
                XCTAssertGreaterThan(period, 1, "\(state) is calm, not a flicker")
                let start = AstronautMotion.at(state, time: 0), again = AstronautMotion.at(state, time: period * 3)
                XCTAssertEqual(start.sweep, again.sweep, accuracy: 0.001, "\(state) loops")
                XCTAssertEqual(start.antenna, again.antenna, accuracy: 0.001, "\(state) loops")
                XCTAssertEqual(start.lift, again.lift, accuracy: 0.001, "\(state) loops")
            } else {
                XCTAssertEqual(state, .offline, "only an offline seat is still")
            }
        }
    }

    func testEachStateMovesExactlyOnePart() {
        for state in SeatDisplayState.allCases {
            var moved = Set<String>()
            for tick in 0..<40 {
                let m = AstronautMotion.at(state, time: Double(tick) * 0.07)
                if abs(m.sweep) > 0.0001 { moved.insert("sweep") }
                if abs(m.antenna) > 0.0001 { moved.insert("antenna") }
                if abs(m.lift) > 0.0001 { moved.insert("lift") }
            }
            let expected: Set<String>
            switch state {
            case .working: expected = ["sweep"]
            case .waiting, .blocked: expected = ["antenna"]
            case .ready: expected = ["lift"]
            case .offline: expected = []
            }
            XCTAssertEqual(moved, expected, "\(state)")
        }
        XCTAssertEqual(AstronautMotion.at(.working, time: 0.9).sweep, 5, accuracy: 0.001, "half a loop is half the 10-unit sweep")
        XCTAssertEqual(AstronautMotion.at(.waiting, time: 0).antenna, -4, accuracy: 0.001)
        XCTAssertEqual(AstronautMotion.at(.waiting, time: 0.9).antenna, 4, accuracy: 0.001)
        XCTAssertEqual(AstronautMotion.at(.blocked, time: 0.8).antenna, 6, accuracy: 0.001)
        XCTAssertEqual(AstronautMotion.at(.ready, time: 0.9).lift, 0.55, accuracy: 0.001)
    }

    func testMotionStopsAndTheMarkTakesOver() {
        for state in SeatDisplayState.allCases where state != .offline {
            XCTAssertTrue(AstronautMotion.animates(state, reduceMotion: false, lowPower: false, scenePhase: .active, calm: false))
            XCTAssertFalse(AstronautMotion.animates(state, reduceMotion: true, lowPower: false, scenePhase: .active, calm: false))
            XCTAssertFalse(AstronautMotion.animates(state, reduceMotion: false, lowPower: true, scenePhase: .active, calm: false))
            XCTAssertFalse(AstronautMotion.animates(state, reduceMotion: false, lowPower: false, scenePhase: .background, calm: false))
            XCTAssertFalse(AstronautMotion.animates(state, reduceMotion: false, lowPower: false, scenePhase: .active, calm: true))
            XCTAssertTrue(AstronautMotion.showsMark(state, animating: false), "\(state) wears a mark when still")
        }
        XCTAssertFalse(AstronautMotion.animates(.offline, reduceMotion: false, lowPower: false, scenePhase: .active, calm: false))
        XCTAssertFalse(AstronautMotion.showsMark(.working, animating: true))
        XCTAssertFalse(AstronautMotion.showsMark(.waiting, animating: true))
        XCTAssertTrue(AstronautMotion.showsMark(.blocked, animating: true))
        XCTAssertTrue(AstronautMotion.showsMark(.ready, animating: true))
        XCTAssertTrue(AstronautMotion.showsMark(.offline, animating: false))
    }

    func testStateMarksAreDistinctShapes() {
        let boxes = SeatDisplayState.allCases.map { LiveAstronautDrawing.markPath($0).boundingRect }
        XCTAssertEqual(Set(boxes.map { "\($0)" }).count, SeatDisplayState.allCases.count)
        for box in boxes { XCTAssertTrue(LiveAstronautDrawing.box.contains(box), "\(box) stays inside the figure") }
    }

    func testStateWordsAndLabels() {
        XCTAssertEqual(SeatDisplayState.allCases.map(\.word), ["Working", "Waiting", "Blocked", "Ready", "Offline"])
        XCTAssertEqual(SeatAstronaut(seat: "codex-15:demo", state: .blocked, name: "codex-15").accessibilityText, "codex-15, Blocked")
        XCTAssertEqual(SeatAstronaut(vendor: .claude, state: .working).accessibilityText, "Claude, Working")
        XCTAssertEqual(SeatDisplayState.blocked.status, .needsYou, "blocked wears the amber attention tone")
    }

    /// The still head draws its state mark in the state colour; the moving head leaves that corner to
    /// the helmet. Checked at every size.
    @MainActor func testStillHeadDrawsTheStateMarkAtEverySize() throws {
        for size in SeatAstronaut.Size.allCases {
            for marked in [true, false] {
                let drawing = LiveAstronautDrawing(
                    vendor: .claude, state: .working, compact: size == .s24, motion: AstronautMotion(), sweeps: !marked,
                    mark: marked,
                    colors: AstronautColors(surface: .black, line: .white, state: Color(red: 0, green: 1, blue: 0),
                                            key: .gray, visor: Color(red: 1, green: 0, blue: 0), visorEnd: nil, ink: .black))
                let side = size.points
                let view = Canvas { context, canvasSize in drawing.draw(in: &context, canvasSize: canvasSize) }
                    .frame(width: side, height: side).background(Color.black)
                let image = try render(view, scale: 4)
                let scale = side / 34, inset = (side - 32 * scale) / 2
                // Inside the play triangle (24,25)-(29,28)-(24,31).
                let mark = try pixel(image, x: Int((inset + 25.6 * scale) * 4), y: Int(28 * scale * 4))
                if marked {
                    XCTAssertEqual(mark, [0, 1, 0], accuracy: 0.05, "\(size) mark")
                } else {
                    XCTAssertLessThan(mark[1] - mark[0], 0.5, "\(size) has no mark while it moves")
                }
                // The visor left of the vendor mark wears the vendor colour.
                let visor = try pixel(image, x: Int((inset + 10.3 * scale) * 4), y: Int(18.4 * scale * 4))
                XCTAssertEqual(visor, [1, 0, 0], accuracy: 0.05, "\(size) visor")
            }
        }
    }

    @MainActor func testLiveHeadKeepsItsSizeForEveryState() throws {
        for size in SeatAstronaut.Size.allCases {
            for state in SeatDisplayState.allCases {
                let image = try render(SeatAstronaut(vendor: .codex, state: state, size: size).environment(\.colorScheme, .dark), scale: 2)
                XCTAssertEqual(image.size.width, size.points, accuracy: 0.5, "\(size) \(state)")
                XCTAssertEqual(image.size.height, size.points, accuracy: 0.5, "\(size) \(state)")
            }
        }
    }

    // MARK: Strip and stage

    func testStripShowsFourHeadsInCrewOrderAndCountsTheRest() {
        XCTAssertEqual(CrewStrip.maxHeads, 4)
        XCTAssertEqual(CrewStrip.shown(crew).heads.map(\.name), ["claude-5", "codex-15", "kimi-2", "codex-16"])
        XCTAssertEqual(CrewStrip.shown(crew).more, 1)
        XCTAssertEqual(CrewStrip.shown(nine).heads.map(\.name), ["codex-11", "codex-15", "kimi-10", "codex-9"],
                       "working seats first, then waiting and blocked in the order given")
        XCTAssertEqual(CrewStrip.shown(nine).more, 5)
        XCTAssertEqual(CrewStrip.shown(Array(nine.prefix(4))).more, 0, "four seats need no count")
        XCTAssertEqual(CrewStrip.shown([]).heads.count, 0)
        XCTAssertEqual(CrewStrip.summary(seats: Array(crew.prefix(2).reversed()), leaderLine: "claude-5 is working on the shell"),
                       "claude-5 is working on the shell, claude-5 working, codex-15 waiting")
    }

    func testCrewOrderIsWorkingThenWaitingAndBlockedThenReadyThenOffline() {
        XCTAssertEqual(CrewSeatDisplay.crewOrder(nine).map(\.state),
                       [.working, .working, .working, .blocked, .waiting, .ready, .ready, .ready, .offline])
        XCTAssertEqual(CrewSeatDisplay.crewOrder(nine).map(\.name),
                       ["codex-11", "codex-15", "kimi-10", "codex-9", "kimi-11", "codex-10", "codex-16", "codex-17", "glm-1"],
                       "seats of one rank keep the order they came in")
        XCTAssertEqual(CrewSeatDisplay.crewOrder(crew), crew, "an ordered crew is left alone")
        XCTAssertEqual(SeatDisplayState.waiting.crewRank, SeatDisplayState.blocked.crewRank)
    }

    /// In the strip a ready head wears no check; every other mark stays, because with the loop stopped
    /// the mark is what tells the states apart.
    @MainActor func testReadyHeadWearsNoCheckWhenTheMarkIsOff() throws {
        for animating in [true, false] {
            XCTAssertFalse(AstronautMotion.showsMark(.ready, animating: animating, readyMark: false))
            XCTAssertTrue(AstronautMotion.showsMark(.ready, animating: animating, readyMark: true))
            XCTAssertTrue(AstronautMotion.showsMark(.blocked, animating: animating, readyMark: false))
            XCTAssertTrue(AstronautMotion.showsMark(.offline, animating: animating, readyMark: false))
        }
        XCTAssertTrue(AstronautMotion.showsMark(.working, animating: false, readyMark: false))
        XCTAssertTrue(AstronautMotion.showsMark(.waiting, animating: false, readyMark: false))
        // On the head itself: the check's corner is drawn with the mark and plain surface without it.
        func corner(_ marked: Bool) throws -> [Double] {
            let head = SeatAstronaut(vendor: .codex, state: .ready, size: .s24, surface: .black, showsStateMark: marked)
                .background(Color.black).environment(\.colorScheme, .dark)
            let scale = 24.0 / 34
            // The check's elbow at (25,31) in the 32 x 34 box.
            return try pixel(try render(head, scale: 4), x: Int(((24 - 32 * scale) / 2 + 25 * scale) * 4), y: Int(31 * scale * 4) - 1)
        }
        XCTAssertGreaterThan(try corner(true).max() ?? 0, 0.3, "the check is drawn")
        XCTAssertLessThan(try corner(false).max() ?? 1, 0.1, "no check, only the surface")
    }

    func testStageListsActiveSeatsThenFoldsTheRest() {
        XCTAssertEqual(CrewStage.ordered(nine).map(\.id), CrewSeatDisplay.crewOrder(nine).map(\.id))
        XCTAssertEqual(CrewStage.active(nine).map(\.name), ["codex-11", "codex-15", "kimi-10", "codex-9", "kimi-11"])
        XCTAssertEqual(CrewStage.rest(nine).map(\.name), ["codex-10", "codex-16", "codex-17", "glm-1"])
        XCTAssertEqual(CrewStage.rest(nine).map(\.state), [.ready, .ready, .ready, .offline], "ready before offline")
        XCTAssertEqual(CrewStage.maxRestHeads, 5)
        XCTAssertEqual(CrewHeads.shown(quiet, limit: CrewStage.maxRestHeads).heads.count, 5)
        XCTAssertEqual(CrewHeads.shown(quiet, limit: CrewStage.maxRestHeads).more, 2)
    }

    func testStageCountAndRestLines() {
        XCTAssertEqual(CrewStage.countLine(nine), "3 working")
        XCTAssertEqual(CrewStage.countLine(crew), "1 working")
        XCTAssertNil(CrewStage.countLine(quiet))
        XCTAssertNil(CrewStage.countLine([]))
        XCTAssertEqual(CrewStage.quietLine, "Nobody is working")
        XCTAssertEqual(CrewStage.restLine(CrewStage.rest(nine)), "3 ready · 1 offline")
        XCTAssertEqual(CrewStage.restLine(Array(quiet.prefix(6))), "6 ready")
        XCTAssertEqual(CrewStage.restLine([quiet[6]]), "1 offline")
    }

    /// Nine seats and a 140-character card title: the line ends in an ellipsis instead of growing, so
    /// the strip is exactly as tall as it is with a three-word line, at the default size and at AX3.
    @MainActor func testStripKeepsOneLineWithNineSeatsAndALongTitle() throws {
        Fonts.register()
        XCTAssertEqual(longTitle.count, 140)
        let longLine = "3 working · codex-11 on \(longTitle)"
        for type in [DynamicTypeSize.large, .accessibility3] {
            let name = type == .large ? "default" : "ax3"
            for width in [320.0, 402.0] {
                let long = fitted(CrewStrip(seats: nine, leaderLine: longLine, onOpen: {}), width: width, type: type)
                let short = fitted(CrewStrip(seats: nine, leaderLine: "3 working", onOpen: {}), width: width, type: type)
                XCTAssertLessThanOrEqual(long.width, width + 0.5, "\(name) at \(width) stays inside its width")
                XCTAssertEqual(long.height, short.height, accuracy: 0.5, "\(name) at \(width): the long line does not wrap")
                XCTAssertGreaterThanOrEqual(long.height, HitTarget.minimum, "\(name) is a full hit target")
            }
            // Heads, count chip and chevron leave the line most of a phone's width.
            let heads = fitted(CrewHeads(seats: nine), width: 402, type: type)
            XCTAssertLessThan(heads.width, type == .large ? 130 : 180, "\(name) heads leave room for the line")
            try save(CrewStrip(seats: nine, leaderLine: longLine, onOpen: {}).frame(width: 402),
                     type: type, name: "strip-nine-\(name)")
        }
        XCTAssertLessThanOrEqual(fitted(CrewStrip(seats: nine, leaderLine: longLine, onOpen: {}), width: 402, type: .large).height, 60,
                                 "the strip stays a strip at the default size")
    }

    /// The strip is one height at every text size whatever its line says, so a poll never moves what
    /// sits above it (#15170). One line at the standard sizes; two lines, always reserved, at the
    /// accessibility sizes, where heads no longer change the height either.
    @MainActor func testStripHeightDoesNotFollowItsLine() {
        Fonts.register()
        let longLine = "3 working · codex-11 on \(longTitle)"
        let lines: [(String, [CrewSeatDisplay])] = [("3 working", nine), (longLine, nine), ("Blocked on a prompt", []),
                                                    ("No crew connected", []), (longLine, []), ("Crew is ready", Array(nine.prefix(1)))]
        for width in [320.0, 402.0, 466.0] {
            for type in DynamicTypeSize.allCases {
                let heights = lines.map { fitted(CrewStrip(seats: $0.1, leaderLine: $0.0, onOpen: {}), width: width, type: type).height }
                for (height, line) in zip(heights, lines) {
                    // At the standard sizes a strip with heads is a point or two taller than one without,
                    // as it was before; there each line is held against one with heads or without.
                    let same = type.isAccessibilitySize || !line.1.isEmpty ? heights[0] : heights[2]
                    XCTAssertEqual(height, same, accuracy: 0.5, "\(line.0.prefix(20)) with \(line.1.count) seats, \(type) at \(width)")
                }
            }
            func strip(_ type: DynamicTypeSize) -> CGFloat {
                fitted(CrewStrip(seats: nine, leaderLine: longLine, onOpen: {}), width: width, type: type).height
            }
            func text(_ lines: String, _ type: DynamicTypeSize) -> CGFloat {
                fitted(Text(lines).font(.tCallout).frame(width: width), width: width, type: type).height
            }
            XCTAssertLessThanOrEqual(strip(.xxxLarge), 60, "one line at the largest standard size at \(width)")
            for type in [DynamicTypeSize.accessibility1, .accessibility3, .accessibility5] {
                XCTAssertEqual(strip(type), text("A\nB", type) + 2 * (Space.sm + 2), accuracy: 1, "two lines at \(type) at \(width)")
            }
        }
    }

    /// The "+N" count is a chip beside the heads, never under the last one: the cluster is wider than
    /// four overlapped heads by the gap and the whole chip.
    @MainActor func testCountChipSitsBesideTheHeads() {
        Fonts.register()
        for type in [DynamicTypeSize.large, .accessibility3] {
            let four = fitted(CrewHeads(seats: Array(nine.prefix(4))), width: 402, type: type).width
            let all = fitted(CrewHeads(seats: nine), width: 402, type: type).width
            XCTAssertEqual(four, 4 * 24 - 3 * 6, accuracy: 0.5, "\(type) four heads overlap by 6")
            XCTAssertGreaterThanOrEqual(all, four + Space.xs + 20, "\(type) the chip has its own space")
        }
    }

    /// Every full row is the same height whatever the seat holds: a 140-character card, a short card
    /// or none. Checked through the whole stage: a crew of long-card seats is exactly as tall as the
    /// same crew with no cards.
    @MainActor func testStageRowsAreOneHeightAndTheCardIsOneLine() throws {
        Fonts.register()
        func working(_ count: Int, card: String?) -> [CrewSeatDisplay] {
            (0..<count).map { CrewSeatDisplay(id: "w\($0)", name: "codex-\($0)", vendor: "codex", state: .working, cardLine: card) }
        }
        for type in [DynamicTypeSize.large, .accessibility3] {
            for width in [300.0, 402.0] {
                let long = stageHeight(working(3, card: "#14986 \(longTitle)"), width: width, type: type)
                let short = stageHeight(working(3, card: "#12 Shell"), width: width, type: type)
                let none = stageHeight(working(3, card: nil), width: width, type: type)
                XCTAssertEqual(long, short, accuracy: 0.5, "\(type) at \(width): a long card does not grow its row")
                XCTAssertEqual(none, short, accuracy: 0.5, "\(type) at \(width): a seat with no card keeps the row height")
                let two = stageHeight(working(2, card: longTitle), width: width, type: type)
                let one = stageHeight(working(1, card: nil), width: width, type: type)
                XCTAssertEqual(long - two, two - one, accuracy: 0.5, "\(type) at \(width): each row adds the same height")
                XCTAssertGreaterThanOrEqual(two - one, HitTarget.minimum, "\(type) a row is a full hit target")
            }
        }
    }

    /// Six ready seats take one row, not six: the stage with them is one row taller than without.
    @MainActor func testReadyAndOfflineSeatsShareOneRow() {
        Fonts.register()
        for type in [DynamicTypeSize.large, .accessibility3] {
            let active = CrewStage.active(nine)
            let without = stageHeight(active, width: 300, type: type)
            let withRest = stageHeight(active + CrewStage.rest(nine), width: 300, type: type)
            let withMore = stageHeight(active + quiet, width: 300, type: type)
            XCTAssertEqual(withRest, withMore, accuracy: 0.5, "\(type): four or seven idle seats, still one row")
            XCTAssertGreaterThanOrEqual(withRest - without, HitTarget.minimum, "\(type) the row is a hit target")
            XCTAssertLessThan(withRest - without, type == .large ? 60 : 110, "\(type) it is one row")
            let heads = fitted(CrewHeads(seats: quiet, limit: CrewStage.maxRestHeads, still: true), width: 300, type: type).width
            XCTAssertGreaterThanOrEqual(heads, 5 * 24 - 4 * 6 + Space.xs + 20, "\(type) five heads and the count chip beside them")
        }
    }

    @MainActor func testStageLaysOutNineSeatsAndAQuietCrewAtDefaultAndAX3() throws {
        Fonts.register()
        let seats = nine.map { $0.name == "codex-11"
            ? CrewSeatDisplay(id: $0.id, name: $0.name, vendor: $0.vendor, state: $0.state, cardLine: "#14986 \(longTitle)") : $0 }
        for type in [DynamicTypeSize.large, .accessibility3] {
            let name = type == .large ? "default" : "ax3"
            for (label, crew) in [("nine", seats), ("quiet", quiet), ("empty", [])] {
                let stage = CrewStage(seats: crew, onSelect: { _ in })
                XCTAssertLessThanOrEqual(fitted(stage, width: 300, type: type).width, 300.5, "\(label) \(name) stays inside the column")
                if label != "empty" { try save(stage.frame(width: 300), type: type, name: "stage-\(label)-\(name)") }
            }
            // Nobody working: the calm line and the one ready row, nothing else.
            XCTAssertLessThan(stageHeight(quiet, width: 300, type: type), stageHeight(seats, width: 300, type: type) / 2,
                              "\(name) a quiet crew is a short stage")
        }
    }

    // MARK: Appearance

    @MainActor func testWindowTakesTheChosenAppearance() {
        XCTAssertEqual(WindowAppearance.style(for: .dark), .dark)
        XCTAssertEqual(WindowAppearance.style(for: .light), .light)
        XCTAssertEqual(WindowAppearance.style(for: nil), .unspecified)
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 320, height: 480))
        window.overrideUserInterfaceStyle = .light
        let probe = WindowAppearance.Probe(style: .dark)
        window.addSubview(probe)
        XCTAssertEqual(window.overrideUserInterfaceStyle, .dark, "the window follows as the view lands in it")
        XCTAssertEqual(window.traitCollection.userInterfaceStyle, .dark)
        XCTAssertEqual(Tokens.bg.uiColor.resolvedColor(with: window.traitCollection), UIColor(hex: Tokens.bg.dark),
                       "tokens resolve dark in a window on a light phone")
        probe.style = .light
        XCTAssertEqual(window.overrideUserInterfaceStyle, .light, "a change lands at once")
        XCTAssertEqual(Tokens.bg.uiColor.resolvedColor(with: window.traitCollection), UIColor(hex: Tokens.bg.light))
        probe.style = .unspecified
        XCTAssertEqual(window.overrideUserInterfaceStyle, .unspecified, "system hands the window back to the phone")
    }

    // MARK: Text size

    func testStepMovesTheSystemSizeAndStopsAtTheEnds() {
        XCTAssertEqual(AppTextSize.steps, -2...2)
        XCTAssertEqual([-5, -2, 0, 2, 9].map(AppTextSize.clampedStep), [-2, -2, 0, 2, 2])
        XCTAssertEqual(AppTextSize.resolved(system: .large, usesSystem: true, step: 2), .large)
        XCTAssertEqual(AppTextSize.resolved(system: .large, usesSystem: false, step: 0), .large)
        XCTAssertEqual(AppTextSize.resolved(system: .large, usesSystem: false, step: 1), .xLarge)
        XCTAssertEqual(AppTextSize.resolved(system: .large, usesSystem: false, step: 2), .xxLarge)
        XCTAssertEqual(AppTextSize.resolved(system: .large, usesSystem: false, step: -2), .small)
        XCTAssertEqual(AppTextSize.resolved(system: .large, usesSystem: false, step: 7), .xxLarge, "a step past the range is held")
        XCTAssertEqual(AppTextSize.resolved(system: .xSmall, usesSystem: false, step: -2), .xSmall)
        XCTAssertEqual(AppTextSize.resolved(system: .small, usesSystem: false, step: -2), .xSmall)
        XCTAssertEqual(AppTextSize.resolved(system: .accessibility5, usesSystem: false, step: 2), .accessibility5)
        XCTAssertEqual(AppTextSize.resolved(system: .accessibility4, usesSystem: false, step: 2), .accessibility5)
        XCTAssertEqual(AppTextSize.resolved(system: .xxxLarge, usesSystem: false, step: 1), .accessibility1)
    }

    @MainActor func testModifierOffsetsFromTheSystemSizeOnce() {
        XCTAssertEqual(seenSize { $0.appTextSize(usesSystem: false, step: 2) }, .xxLarge)
        XCTAssertEqual(seenSize { $0.appTextSize(usesSystem: true, step: 2) }, .large)
        XCTAssertEqual(seenSize { $0.appTextSize(usesSystem: false, step: -1) }, .medium)
        // Applied at the root and again on a screen: still one offset from the system size.
        XCTAssertEqual(seenSize { $0.appTextSize(usesSystem: false, step: 2).appTextSize(usesSystem: false, step: 2) },
                       .xxLarge)
    }

    // MARK: Helpers

    @MainActor private func stageHeight(_ seats: [CrewSeatDisplay], width: CGFloat, type: DynamicTypeSize) -> CGFloat {
        fitted(CrewStage(seats: seats, onSelect: { _ in }), width: width, type: type).height
    }

    @MainActor private func fitted<V: View>(_ view: V, width: CGFloat, type: DynamicTypeSize) -> CGSize {
        let host = UIHostingController(rootView: view.dynamicTypeSize(type).environment(\.colorScheme, .dark))
        return host.sizeThatFits(in: CGSize(width: width, height: 10_000))
    }

    /// Writes a render for the card report when `CREW_RENDER_DIR` is set; otherwise only checks it draws.
    @MainActor private func save<V: View>(_ view: V, type: DynamicTypeSize, name: String) throws {
        let image = try render(view.dynamicTypeSize(type).background(Palette.bg).environment(\.colorScheme, .dark), scale: 3)
        XCTAssertGreaterThan(image.size.height, 40, name)
        guard let dir = ProcessInfo.processInfo.environment["CREW_RENDER_DIR"], let data = image.pngData() else { return }
        try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
        try data.write(to: URL(fileURLWithPath: dir).appendingPathComponent("\(name).png"))
    }

    @MainActor private func seenSize(_ wrap: (TypeProbe) -> some View) -> DynamicTypeSize? {
        let box = TypeBox()
        let host = UIHostingController(rootView: wrap(TypeProbe(box: box)).dynamicTypeSize(.large))
        host.view.frame = CGRect(x: 0, y: 0, width: 100, height: 100)
        host.view.layoutIfNeeded()
        _ = host.sizeThatFits(in: CGSize(width: 100, height: 100))
        return box.size
    }
}

private final class TypeBox { var size: DynamicTypeSize? }

private struct TypeProbe: View {
    let box: TypeBox
    @Environment(\.dynamicTypeSize) private var size
    var body: some View {
        box.size = size
        return Text("Aa").font(.tBody)
    }
}
