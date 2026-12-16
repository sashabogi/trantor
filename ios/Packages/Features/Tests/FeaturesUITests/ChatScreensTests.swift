import XCTest

final class ChatScreensTests: XCTestCase {
    @MainActor func testDirectDemoProjectLaunchLoadsChatAndCanSend() {
        let app = XCUIApplication()
        app.launchArguments = ["-demo", "-project", "trantor"]
        app.launch()
        defer { app.terminate() }
        XCTAssertTrue(app.buttons["project.banner"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["The focused tests pass. I'm checking how live replies appear on the iPad."].exists)
        let composer = app.textFields["chat.composer"].exists ? app.textFields["chat.composer"] : app.textViews["chat.composer"]
        XCTAssertTrue(composer.waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["chat.attach"].isEnabled)
        composer.tap()
        composer.typeText("Continue the direct launch demo")
        XCTAssertTrue(app.buttons["chat.send"].isEnabled)
        app.buttons["chat.send"].tap()
        XCTAssertTrue(app.staticTexts["Queued"].waitForExistence(timeout: 5))
        capture("direct-demo-project-chat")
    }

    @MainActor func testProjectDefaultsToChatAndCanQueueMessageThenOpenBoard() {
        let app = XCUIApplication()
        app.launchArguments = ["-demo", "-tab", "projects"]
        app.launch()
        let project = app.buttons["projects.row.trantor"]
        XCTAssertTrue(project.waitForExistence(timeout: 10))
        for _ in 0..<4 where !project.isHittable { app.swipeUp() }
        project.tap()
        let composer = app.textFields["chat.composer"].exists ? app.textFields["chat.composer"] : app.textViews["chat.composer"]
        XCTAssertTrue(composer.waitForExistence(timeout: 8))
        XCTAssertTrue(app.buttons["project.banner"].exists)
        XCTAssertTrue(app.buttons["chat.ask.option.demo-project-question.0"].exists)
        XCTAssertFalse(app.buttons["chat.send"].isEnabled)
        capture("project-chat")
        composer.tap()
        composer.typeText("Please continue with the chat drill")
        XCTAssertTrue(app.buttons["chat.send"].isEnabled)
        app.buttons["chat.send"].tap()
        XCTAssertTrue(app.staticTexts["Queued"].waitForExistence(timeout: 5))
        capture("prompt-queued")
        app.swipeDown()   // the transcript dismisses the keyboard interactively; there is no keyboard toolbar
        app.buttons["project.actions"].tap()
        app.buttons["project.board"].tap()
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "iOS companion: the full build")).firstMatch.waitForExistence(timeout: 8))
        app.terminate()
    }

    @MainActor func testNoRelayDisablesComposerWithReason() {
        let app = XCUIApplication()
        app.launchArguments = ["-demo", "-tab", "projects"]
        app.launch()
        let project = app.buttons["projects.row.example-project-e"]
        XCTAssertTrue(project.waitForExistence(timeout: 10))
        for _ in 0..<4 where !project.isHittable { app.swipeUp() }
        project.tap()
        XCTAssertTrue(app.staticTexts["No Mac is relaying this project. Open Trantor on your Mac."].waitForExistence(timeout: 8))
        XCTAssertFalse(app.buttons["chat.send"].isEnabled)
        app.terminate()
    }

    // The operator's real path: no -project/-section shortcut. The keyboard belongs to a tap on
    // the composer only — opening the chat, switching to Crew and back must never raise it.
    @MainActor func testChatOpensAndSwitchesSectionsWithoutKeyboardUntilComposerTap() {
        let app = XCUIApplication()
        app.launchArguments = ["-demo", "-tab", "projects"]
        app.launch()
        defer { app.terminate() }
        let project = app.buttons["projects.row.trantor"]
        XCTAssertTrue(project.waitForExistence(timeout: 10))
        for _ in 0..<4 where !project.isHittable { app.swipeUp() }
        project.tap()
        let composer = app.textFields["chat.composer"].exists ? app.textFields["chat.composer"] : app.textViews["chat.composer"]
        XCTAssertTrue(composer.waitForExistence(timeout: 8))
        XCTAssertFalse(app.keyboards.firstMatch.waitForExistence(timeout: 2))
        app.buttons["project.actions"].tap()
        app.buttons["project.crew"].tap()
        XCTAssertTrue(app.buttons["crew.add"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.keyboards.firstMatch.waitForExistence(timeout: 2))
        app.buttons["Done"].tap()
        XCTAssertTrue(composer.waitForExistence(timeout: 5))
        XCTAssertFalse(app.keyboards.firstMatch.waitForExistence(timeout: 2))
        composer.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 8))
        capture("chat-keyboard-on-tap")
    }

    @MainActor func testProjectBannerOverlaysChatAndDismisses() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["-demo", "-project", "trantor"]
        app.launch()
        defer { app.terminate() }
        let banner = app.buttons["project.banner"]
        XCTAssertTrue(banner.waitForExistence(timeout: 10))
        for label in ["Needs you", "In progress", "Crew"] {
            XCTAssertTrue(banner.label.contains(label))
        }
        let transcript = app.scrollViews["chat.transcript"]
        XCTAssertTrue(transcript.waitForExistence(timeout: 5))
        XCTAssertGreaterThan(transcript.frame.width, app.windows.firstMatch.frame.width * 0.75)
        XCTAssertFalse(app.staticTexts["At a glance"].exists)
        capture("project-closed")
        let composer = app.textFields["chat.composer"].exists ? app.textFields["chat.composer"] : app.textViews["chat.composer"]
        composer.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
        let frame = transcript.frame
        capture("project-keyboard")
        let handle = app.buttons["project.collapse"]
        banner.tap()
        XCTAssertTrue(handle.waitForExistence(timeout: 5))
        capture("project-dropdown")
        handle.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 1))
            .withOffset(CGVector(dx: 0, dy: 20)).tap()
        XCTAssertTrue(handle.waitForNonExistence(timeout: 3))
        XCTAssertEqual(transcript.frame, frame)
        banner.tap()
        XCTAssertTrue(handle.waitForExistence(timeout: 5))
        handle.swipeUp()
        XCTAssertTrue(handle.waitForNonExistence(timeout: 3))
        XCTAssertEqual(transcript.frame, frame)
        XCTAssertTrue(app.keyboards.firstMatch.exists)
        banner.tap()
        let question = app.buttons["Which project should we review next?"]
        XCTAssertTrue(question.waitForExistence(timeout: 5))
        question.tap()
        XCTAssertTrue(handle.waitForNonExistence(timeout: 3))
        XCTAssertTrue(app.buttons["chat.ask.option.demo-project-question.0"].isHittable)
    }

    // Send empties the field with the tap while the keyboard stays up, dims Send, and shows the
    // message; the next message can be typed without touching the field again.
    @MainActor func testSendEmptiesTheChatComposerAndKeepsTheKeyboard() {
        let app = XCUIApplication()
        app.launchArguments = ["-demo", "-project", "trantor"]
        app.launch()
        defer { app.terminate() }
        let composer = app.textFields["chat.composer"].exists ? app.textFields["chat.composer"] : app.textViews["chat.composer"]
        XCTAssertTrue(composer.waitForExistence(timeout: 10))
        let empty = composer.value as? String
        let newest = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "The focused tests pass")).firstMatch
        composer.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
        sleep(1)
        XCTAssertTrue(newest.frame.maxY <= composer.frame.minY,
                      "the newest message stays in view when the keyboard comes up: \(newest.frame), composer \(composer.frame)")
        composer.typeText("Composer clears when sent")
        XCTAssertEqual(composer.value as? String, "Composer clears when sent")
        app.buttons["chat.send"].tap()
        XCTAssertEqual(composer.value as? String, empty, "the field is empty as soon as Send is tapped")
        XCTAssertFalse(app.buttons["chat.send"].isEnabled, "Send is dimmed again")
        XCTAssertTrue(app.keyboards.firstMatch.exists, "the keyboard stays up")
        let sent = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "Composer clears when sent")).firstMatch
        XCTAssertTrue(sent.waitForExistence(timeout: 5), "the message is in the conversation")
        XCTAssertTrue(app.staticTexts["Queued"].waitForExistence(timeout: 5))
        sleep(1)
        capture("composer-after-send")
        XCTAssertTrue(sent.frame.minY >= 0 && sent.frame.maxY <= composer.frame.minY,
                      "the conversation scrolled to the message: \(sent.frame) above the composer at \(composer.frame)")
        XCTAssertEqual(composer.value as? String, empty, "the field is still empty after the hub answered")
        composer.typeText("Next one")
        XCTAssertEqual(composer.value as? String, "Next one", "the field kept focus")
        capture("composer-cleared")
    }

    @MainActor func testSendEmptiesTheThreadAndSeatComposers() {
        for (tab, row) in [("inbox", "inbox.thread."), ("fleet", "fleet.select.")] {
            let app = XCUIApplication()
            app.launchArguments = ["-demo", "-tab", tab]
            app.launch()
            let open = app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH %@", row)).firstMatch
            XCTAssertTrue(open.waitForExistence(timeout: 10), tab)
            open.tap()
            let composer = app.textFields.matching(NSPredicate(format: "identifier BEGINSWITH %@", "composer.")).firstMatch
            XCTAssertTrue(composer.waitForExistence(timeout: 8), tab)
            for _ in 0..<4 where !composer.isHittable { app.swipeUp() }
            let empty = composer.value as? String
            composer.tap()
            XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5), tab)
            composer.typeText("Field clears when sent")
            let send = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@ AND label == %@", "composer.", "Send")).firstMatch
            XCTAssertTrue(send.isEnabled, tab)
            send.tap()
            XCTAssertEqual(composer.value as? String, empty, "\(tab): the field is empty as soon as Send is tapped")
            XCTAssertTrue(app.keyboards.firstMatch.exists, "\(tab): the keyboard stays up")
            XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "Sent to")).firstMatch.waitForExistence(timeout: 5), tab)
            XCTAssertEqual(composer.value as? String, empty, tab)
            XCTAssertFalse(send.isEnabled, "\(tab): Send is dimmed again")
            composer.typeText("Next one")
            XCTAssertEqual(composer.value as? String, "Next one", "\(tab): the field kept focus")
            app.terminate()
        }
    }

    @MainActor private func capture(_ name: String) {
        let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        attachment.name = name; attachment.lifetime = .keepAlways
        add(attachment)
    }
}
