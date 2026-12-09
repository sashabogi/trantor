import XCTest

@MainActor
final class IOSNavigationScreensTests: XCTestCase {
    func testSettingsOpensAndReturnsToEveryTab() {
        for tab in ["now", "projects", "fleet", "activity"] {
            let app = XCUIApplication()
            app.launchArguments = ["-demo", "-tab", tab]
            app.launch()
            let settings = app.buttons["shell.settings"]
            XCTAssertTrue(settings.waitForExistence(timeout: 10), "Settings on \(tab)")
            XCTAssertTrue(settings.isHittable, "Settings stays in the system bar on \(tab)")
            settings.tap()
            let done = app.buttons["settings.done"]
            XCTAssertTrue(done.waitForExistence(timeout: 5))
            XCTAssertTrue(done.isHittable)
            if tab == "now" { capture("settings-closed") }
            done.tap()
            XCTAssertTrue(settings.waitForExistence(timeout: 5))
            XCTAssertFalse(done.exists)
            let selected = app.buttons[tab.capitalized]
            if selected.exists { XCTAssertTrue(selected.isSelected, "Return to \(tab)") }
            app.terminate()
        }
    }

    func testProjectSheetsAndCardDetailHaveVisibleExits() {
        let app = XCUIApplication()
        app.launchArguments = ["-demo", "-project", "trantor"]
        app.launch()
        defer { app.terminate() }
        for panel in ["crew", "board"] {
            let entry = app.buttons["project.\(panel)"]
            XCTAssertTrue(entry.waitForExistence(timeout: 10)); entry.tap()
            let done = app.buttons["Done"]
            XCTAssertTrue(done.waitForExistence(timeout: 5)); XCTAssertTrue(done.isHittable)
            if panel == "crew" {
                app.buttons["crew.add"].tap()
                let cancel = app.buttons["Cancel"]
                XCTAssertTrue(cancel.waitForExistence(timeout: 5)); XCTAssertTrue(cancel.isHittable)
                cancel.tap()
            } else {
                let card = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "board.card.")).firstMatch
                if card.waitForExistence(timeout: 5) {
                    card.tap()
                    let back = backButton(app)
                    XCTAssertTrue(back.waitForExistence(timeout: 5)); XCTAssertTrue(back.isHittable)
                    back.tap()
                } else { XCTFail("Demo board must expose a card") }
            }
            done.tap()
            XCTAssertTrue(entry.waitForExistence(timeout: 5))
        }
    }

    func testPairingHelpCanReturnToTheApp() {
        let app = XCUIApplication()
        app.launchArguments = ["-demo", "-tab", "settings"]
        app.launch()
        defer { app.terminate() }
        let pair = app.buttons["Pair again"]
        XCTAssertTrue(app.buttons["settings.done"].waitForExistence(timeout: 10))
        for _ in 0..<12 where !pair.exists || !pair.isHittable { app.swipeUp() }
        XCTAssertTrue(pair.exists); XCTAssertTrue(pair.isHittable); pair.tap()
        let primary = app.buttons["onboarding.primary"]
        XCTAssertTrue(primary.waitForExistence(timeout: 5)); primary.tap()
        let back = backButton(app)
        XCTAssertTrue(back.waitForExistence(timeout: 5)); XCTAssertTrue(back.isHittable); back.tap()
        let cancel = app.buttons["Cancel"]
        XCTAssertTrue(cancel.waitForExistence(timeout: 5)); XCTAssertTrue(cancel.isHittable); cancel.tap()
        XCTAssertTrue(app.buttons["shell.settings"].waitForExistence(timeout: 5))
    }

    func testActivityThreadNewMessageAndFleetSeatHaveExits() {
        let app = XCUIApplication()
        app.launchArguments = ["-demo", "-tab", "inbox"]
        app.launch()
        let newMessage = app.buttons["inbox.new"]
        XCTAssertTrue(newMessage.waitForExistence(timeout: 10)); newMessage.tap()
        let cancel = app.buttons["Cancel"]
        XCTAssertTrue(cancel.waitForExistence(timeout: 5)); XCTAssertTrue(cancel.isHittable); cancel.tap()
        let thread = app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH %@", "inbox.thread.")).firstMatch
        XCTAssertTrue(thread.waitForExistence(timeout: 5)); thread.tap()
        let back = backButton(app)
        XCTAssertTrue(back.waitForExistence(timeout: 5)); XCTAssertTrue(back.isHittable); back.tap()
        XCTAssertTrue(newMessage.waitForExistence(timeout: 5))
        app.terminate()
        app.launchArguments = ["-demo", "-tab", "fleet"]
        app.launch()
        defer { app.terminate() }
        let seat = app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH %@", "fleet.select.")).firstMatch
        XCTAssertTrue(seat.waitForExistence(timeout: 10)); seat.tap()
        XCTAssertTrue(back.waitForExistence(timeout: 5)); XCTAssertTrue(back.isHittable); back.tap()
        XCTAssertTrue(app.buttons["shell.settings"].exists)
    }

    func testJumpToLatestShowsUnreadAndReturnsToBottom() {
        let app = XCUIApplication()
        app.launchArguments = ["-demo", "-project", "trantor"]
        app.launch()
        defer { app.terminate() }
        let transcript = app.scrollViews["chat.transcript"]
        XCTAssertTrue(transcript.waitForExistence(timeout: 10))
        // Make enough real outgoing text to scroll on every Duo pose.
        let composer = app.textFields["chat.composer"].exists ? app.textFields["chat.composer"] : app.textViews["chat.composer"]
        for index in 0..<3 {
            composer.tap()
            composer.typeText("Reading position message \(index). " + String(repeating: "Keep this conversation readable. ", count: 8))
            app.buttons["chat.send"].tap()
        }
        transcript.swipeDown()
        transcript.swipeDown()
        let latest = app.buttons["chat.latest"]
        XCTAssertTrue(latest.waitForExistence(timeout: 5)); XCTAssertTrue(latest.isHittable)
        composer.tap(); composer.typeText("New text while reading history")
        app.buttons["chat.send"].tap()
        let unread = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@", "New messages below"), object: latest)
        XCTAssertEqual(XCTWaiter.wait(for: [unread], timeout: 5), .completed)
        transcript.coordinate(withNormalizedOffset: CGVector(dx: 0.05, dy: 0.2)).tap()
        capture("jump-to-latest")
        latest.tap()
        let gone = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: latest)
        XCTAssertEqual(XCTWaiter.wait(for: [gone], timeout: 5), .completed)
    }

    private func backButton(_ app: XCUIApplication) -> XCUIElement {
        // The Duo exposes native navigation arrows by identifier, without the iPhone's Back label.
        app.buttons.matching(identifier: "BackButton").allElementsBoundByIndex.last(where: \.isHittable)
            ?? app.buttons["Back"]
    }

    private func capture(_ name: String) {
        let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        attachment.name = name; attachment.lifetime = .keepAlways; add(attachment)
        print("READING_CAPTURE \(name)")
        Thread.sleep(forTimeInterval: 5)
    }
}
