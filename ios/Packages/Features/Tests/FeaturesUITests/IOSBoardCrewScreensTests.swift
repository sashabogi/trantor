import XCTest

@MainActor
final class IOSBoardCrewScreensTests: XCTestCase {
    func testBoardAndCrewSheetsKeepVisibleCloseAndSeatActions() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["-demo", "-project", "trantor"]
        app.launch()
        defer { app.terminate() }
        let crew = app.buttons["project.crew"]
        XCTAssertTrue(crew.waitForExistence(timeout: 10))
        crew.tap()
        let crewClose = app.buttons["Done"].firstMatch
        XCTAssertTrue(crewClose.waitForExistence(timeout: 5))
        XCTAssertTrue(crewClose.isHittable)
        capture("crew-system-close")
        let tile = app.buttons["crew.row.codex-4"]
        for _ in 0..<4 where !tile.isHittable { app.swipeUp() }
        XCTAssertTrue(tile.isHittable)
        tile.tap()
        let seatClose = app.buttons["crew.seat.close"]
        XCTAssertTrue(seatClose.waitForExistence(timeout: 5))
        XCTAssertTrue(seatClose.isHittable)
        capture("seat-system-close")
        let swap = app.buttons["crew.swap.codex-4"]
        for _ in 0..<5 where !swap.isHittable { app.swipeUp() }
        XCTAssertTrue(swap.isHittable)
        swap.tap()
        let cancel = app.buttons["Cancel"].firstMatch
        XCTAssertTrue(cancel.waitForExistence(timeout: 5))
        XCTAssertTrue(cancel.isHittable)
        cancel.tap()
        let stop = app.buttons["crew.stop.codex-4"]
        for _ in 0..<4 where !stop.isHittable { app.swipeUp() }
        XCTAssertTrue(stop.isHittable)
        stop.tap()
        XCTAssertTrue(app.alerts["Stop seat?"].waitForExistence(timeout: 5))
        app.alerts["Stop seat?"].buttons["Cancel"].tap()
        seatClose.tap()
        crewClose.tap()
        let board = app.buttons["project.board"]
        XCTAssertTrue(board.waitForExistence(timeout: 5))
        board.tap()
        let boardClose = app.buttons["Done"].firstMatch
        XCTAssertTrue(boardClose.waitForExistence(timeout: 5))
        XCTAssertTrue(boardClose.isHittable)
        capture("board-system-close")
        let card = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "board.card.")).firstMatch
        for _ in 0..<5 where !card.isHittable { app.swipeUp() }
        XCTAssertTrue(card.isHittable)
        card.tap()
        let cardClose = app.buttons["card.close"]
        XCTAssertTrue(cardClose.waitForExistence(timeout: 5))
        XCTAssertTrue(cardClose.isHittable)
        capture("card-system-close")
        cardClose.tap()
        boardClose.tap()
        XCTAssertTrue(board.isHittable)
    }
    private func capture(_ name: String) {
        let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
