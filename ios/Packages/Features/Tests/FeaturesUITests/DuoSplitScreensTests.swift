import XCTest

final class DuoSplitScreensTests: XCTestCase {
    @MainActor func testProjectPosesKeepChatBesideCrewAndBoard() {
        capturePoses(screen: "project", arguments: ["-project", "trantor"],
                     composer: { $0.textFields["chat.composer"] }, send: { $0.buttons["chat.send"] }) { app in
            // The project opens on its Board segment; Crew holds the add-seat control.
            XCTAssertTrue(app.buttons["Crew"].waitForExistence(timeout: 10), "Use the open Duo display")
            app.buttons["Crew"].tap()
            XCTAssertTrue(app.buttons["crew.add"].waitForExistence(timeout: 5))
            app.buttons["Board"].tap()
            let card = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "iOS companion: the full build")).firstMatch
            XCTAssertTrue(card.waitForExistence(timeout: 5))
            // Open, the chat stays beside the Board; closed, the Board takes the single column.
            let window = app.windows.firstMatch.frame
            let open = max(window.width, window.height) >= 900
            if open { XCTAssertTrue(app.buttons["chat.send"].exists) }
            // A card opens from the Board pane and keeps its wash (#12360).
            card.tap()
            XCTAssertTrue(app.buttons["Post note"].waitForExistence(timeout: 5), "The card must open from the Board pane")
            self.assertGroundReachesEdges(app, pose: "card detail")
            app.buttons["BackButton"].firstMatch.tap()
            XCTAssertTrue(app.buttons["Board"].waitForExistence(timeout: 5))
            app.buttons["Crew"].tap()
            XCTAssertTrue(app.buttons["crew.add"].waitForExistence(timeout: 5))
            if !open { app.buttons["Chat"].tap() }
        }
    }

    @MainActor func testDecisionsPosesKeepQueueBesideSelectedActions() {
        // The card's own identifier covers its children, so the note field is found by its label.
        capturePoses(screen: "decisions", arguments: ["-tab", "decisions"], composer: { $0.textFields["Note (optional)"] }, send: nil) { app in
            let gate = self.row(app, prefix: "decisions.select.gate-").firstMatch
            XCTAssertTrue(gate.waitForExistence(timeout: 10), "Use the open Duo display")
            gate.tap()
            XCTAssertTrue(app.buttons["Verified"].waitForExistence(timeout: 5))
        }
    }

    @MainActor func testFleetPosesKeepSessionsBesideSeatMessage() {
        // The seat composer is the shared inbox composer, named for the selected seat.
        capturePoses(screen: "fleet", arguments: ["-tab", "fleet"],
                     composer: { $0.textFields.matching(NSPredicate(format: "identifier BEGINSWITH %@", "composer.")).firstMatch },
                     send: { $0.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@ AND label == %@", "composer.", "Send")).firstMatch }) { app in
            let seats = self.row(app, prefix: "fleet.select.")
            XCTAssertTrue(seats.firstMatch.waitForExistence(timeout: 10), "Use the open Duo display")
            if seats.count > 1 { seats.element(boundBy: 1).tap() }
        }
    }

    // Selectable rows carry their identifier on the row container, not on the button inside it.
    @MainActor private func row(_ app: XCUIApplication, prefix: String) -> XCUIElementQuery {
        app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH %@", prefix))
    }

    @MainActor private func capturePoses(screen: String, arguments: [String], composer: (XCUIApplication) -> XCUIElement,
                                         send: ((XCUIApplication) -> XCUIElement)?, prepare: (XCUIApplication) -> Void) {
        continueAfterFailure = false
        let app = XCUIApplication()
        defer { app.terminate() }
        for landscape in [true, false] {
            app.launchArguments = ["-demo"] + arguments
            app.launch()
            for _ in 0..<4 {
                let frame = app.windows.firstMatch.frame
                if (frame.width > frame.height) == landscape { break }
                // Rotate in-process; DUO_ROTATE asks the runner to use Device Hub when that is allowed.
                XCUIDevice.shared.orientation = landscape ? .landscapeLeft : .portrait
                Thread.sleep(forTimeInterval: 2)
                if (app.windows.firstMatch.frame.width > app.windows.firstMatch.frame.height) == landscape { break }
                print("DUO_ROTATE")
                Thread.sleep(forTimeInterval: 3)
            }
            prepare(app)
            let field = composer(app)
            XCTAssertTrue(field.waitForExistence(timeout: 5))
            let pose = landscape ? "landscape" : "portrait"
            XCTAssertFalse(app.keyboards.firstMatch.exists, "The plain pose must have its keyboard hidden")
            capture("\(screen)-\(pose)")
            assertGroundReachesEdges(app, pose: pose)
            let full = app.windows.firstMatch.frame
            // The closed Duo is a single display, one column under four tabs; the fold checks are the open display's.
            let open = max(full.width, full.height) >= 900
            if screen == "project" && !landscape && open { assertNoSeamAtFold(app) }
            let rail = app.buttons["shell.rail.now"]
            if !open {
                XCTAssertFalse(rail.exists, "The closed Duo uses the bottom tab bar, not the rail")
                // Closed landscape floats the system tabs at the side with no TabBar element, so find them by title.
                for title in ["Now", "Projects", "Fleet", "Activity"] {
                    let tab = app.buttons.matching(NSPredicate(format: "label == %@ AND identifier != %@", title, "BackButton")).firstMatch
                    XCTAssertTrue(tab.isHittable, "The closed Duo shows its \(title) tab")
                }
            } else if landscape {
                XCTAssertGreaterThan(full.width, full.height)
                XCTAssertGreaterThan(field.frame.midX, full.midX, "The interactive pane belongs right of the fold")
                // Board 47: no horizontal bar in open landscape; the app menu is pinned bottom-right.
                XCTAssertTrue(rail.waitForExistence(timeout: 5), "Open landscape shows the app rail")
                XCTAssertFalse(app.tabBars.firstMatch.isHittable, "Open landscape draws no horizontal tab bar")
                // The landscape status-bar column is a safe-area strip, so measure the rail's trailing edge.
                XCTAssertGreaterThan(rail.frame.maxX, full.width - 140, "The rail sits at the right edge")
                XCTAssertGreaterThan(rail.frame.minX, field.frame.maxX, "The rail sits right of the interactive pane")
                XCTAssertGreaterThan(app.buttons["shell.rail.activity"].frame.maxY, full.height * 0.75, "The rail sits at the bottom")
            } else {
                XCTAssertLessThan(full.width, full.height)
                XCTAssertGreaterThan(field.frame.midY, full.midY, "The interactive pane belongs below the fold")
                XCTAssertFalse(rail.exists, "Open portrait uses the bottom tab bar, not the rail")
                XCTAssertTrue(app.tabBars.firstMatch.exists)
            }
            field.tap()
            field.typeText("Review this layout")
            XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
            XCTAssertLessThanOrEqual(field.frame.maxY, app.keyboards.firstMatch.frame.minY + 1)
            if let send = send?(app) {
                XCTAssertTrue(send.isHittable)
                XCTAssertLessThanOrEqual(send.frame.maxY, app.keyboards.firstMatch.frame.minY + 1)
            }
            if landscape && open {
                let keys = app.keyboards.firstMatch.frame
                XCTAssertLessThanOrEqual(app.buttons["shell.rail.activity"].frame.maxY, keys.minY + 1, "The rail rides above the keyboard")
                XCTAssertGreaterThan(rail.frame.maxX, full.width - 140, "The rail stays at the right edge with keys up")
                XCTAssertTrue(app.buttons["shell.rail.projects"].isHittable)
            }
            capture("\(screen)-\(pose)-keyboard")
            if screen == "project" && !landscape && open {
                let summary = app.otherElements["crew.summary"]
                XCTAssertTrue(summary.waitForExistence(timeout: 5))
                XCTAssertLessThanOrEqual(summary.frame.maxY, app.staticTexts["Context use"].frame.minY + 1,
                                         "Portrait typing keeps the crew strip above the chat")
            }
            app.terminate()
        }
    }

    // Black above or below the panes means the wash stopped at the split (#12300).
    @MainActor private func assertGroundReachesEdges(_ app: XCUIApplication, pose: String) {
        guard let image = app.windows.firstMatch.screenshot().image.cgImage else { return XCTFail("No screenshot") }
        for (edge, y) in [("top", 0.02), ("bottom", 0.985)] {
            XCTAssertGreaterThan(pixel(image, x: 0.1, y: y).max() ?? 0, 5, "\(pose) \(edge) edge is black")
        }
    }

    // One wash spans both panes, so its color doesn't step at the fold (#12319).
    @MainActor private func assertNoSeamAtFold(_ app: XCUIApplication) {
        guard let image = app.windows.firstMatch.screenshot().image.cgImage else { return XCTFail("No screenshot") }
        let above = pixel(image, x: 0.01, y: 0.47), below = pixel(image, x: 0.01, y: 0.53)
        XCTAssertEqual(above.count, 3)
        XCTAssertLessThan(zip(above, below).map { abs($0 - $1) }.max() ?? 255, 12, "portrait wash steps at the fold")
    }

    private func pixel(_ image: CGImage, x: Double, y: Double) -> [Int] {
        var bytes = [UInt8](repeating: 0, count: 4)
        let context = CGContext(data: &bytes, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 4,
                                space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
        let sample = CGRect(x: Double(image.width) * x, y: Double(image.height) * y, width: 1, height: 1)
        guard let dot = image.cropping(to: sample) else { return [] }
        context?.draw(dot, in: CGRect(x: 0, y: 0, width: 1, height: 1))
        return bytes[0...2].map { Int($0) }
    }

    @MainActor private func capture(_ name: String) {
        // The runner captures the display the pose lights: primary-1 open, the main display closed.
        let acknowledgment = FileManager.default.temporaryDirectory.appendingPathComponent("duo-captured-\(name)")
        try? FileManager.default.removeItem(at: acknowledgment)
        print("DUO_CAPTURE \(name)")
        fflush(stdout)
        let deadline = Date().addingTimeInterval(30)
        while !FileManager.default.fileExists(atPath: acknowledgment.path) && Date() < deadline {
            Thread.sleep(forTimeInterval: 0.1)
        }
        XCTAssertTrue(FileManager.default.fileExists(atPath: acknowledgment.path), "The host must capture this pose before the UI advances")
    }
}
