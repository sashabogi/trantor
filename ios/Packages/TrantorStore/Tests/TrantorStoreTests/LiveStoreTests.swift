import XCTest
import TrantorCore
@testable import TrantorStore

@MainActor
final class LiveStoreTests: XCTestCase {
    func testPutAwaySendsNoMessageAndBringBackRestores() async {
        let hub = StubHub()
        let item = LiveItem(id: "shot-1", project: "trantor", title: "Lighting test", state: "done")
        hub.liveItemsData = [item]
        let store = LiveStore(api: hub)

        await store.refresh()
        XCTAssertTrue(store.tidySupported)
        XCTAssertEqual(store.newItems.map(\.id), ["shot-1"])
        XCTAssertEqual(store.doneTotal, 0)

        let shelved = await store.putAway(item)
        XCTAssertEqual(shelved?.putAway?.reason, .putAway)
        XCTAssertEqual(store.newItems.count, 0)
        XCTAssertEqual(store.doneTotal, 1)
        XCTAssertFalse(hub.calls.contains(where: { $0.hasPrefix("sendPrompt") || $0.hasPrefix("send:") }),
                       "Put away must never send a chat message")

        let restored = await store.bringBack(shelved!)
        XCTAssertNil(restored?.putAway)
        XCTAssertEqual(store.doneTotal, 0)
        XCTAssertEqual(store.newItems.map(\.id), ["shot-1"])
    }

    func testTidyUpHonorsKeepAndSupportsUndo() async {
        let hub = StubHub()
        let a = LiveItem(id: "a", project: "trantor", title: "Approved shot", state: "done", mark: "approved")
        let b = LiveItem(id: "b", project: "short-film", title: "Old draft", state: "done", mark: "old")
        hub.liveItemsData = [a, b]
        let store = LiveStore(api: hub)

        await store.refresh()
        XCTAssertEqual(store.tidyPreview?.total, 2)
        XCTAssertEqual(store.tidyPreview?.projects, 2)

        let applied = await store.applyTidy(keep: [("short-film", "b")])
        XCTAssertEqual(applied?.count, 1)
        XCTAssertEqual(store.doneTotal, 1)
        XCTAssertEqual(store.items.map(\.id), ["b"])
        XCTAssertNotNil(store.lastUndo)

        await store.undoTidy()
        XCTAssertNil(store.lastUndo)
        XCTAssertEqual(store.doneTotal, 0)
        XCTAssertEqual(Set(store.items.map(\.id)), ["a", "b"])
    }

    func testOldHubFallbackKeepsLiveWorkingWithoutTidyControls() async {
        let hub = StubHub()
        hub.liveTidyUnsupported = true
        hub.liveItemsData = [LiveItem(id: "legacy", project: "trantor", title: "Legacy item", state: "done", mark: "waits")]
        let store = LiveStore(api: hub)

        await store.refresh()
        XCTAssertFalse(store.tidySupported)
        XCTAssertEqual(store.waitingItems.map(\.id), ["legacy"])
        XCTAssertNil(store.tidyPreview)
        XCTAssertEqual(store.doneTotal, 0)
    }

    func testCountsAndMoreSlicesFor9Plus2DoneAnd6And40AcrossSectionsAndPagedDone() async {
        let hub = StubHub()
        hub.liveDonePageLimit = 6
        let doneStamp = LivePutAway(by: "owner", at: 1000, reason: .putAway)

        // 9 active waiting + 2 more waiting on Done -> Waits for you 9, 4 more.
        let activeWaiting = (1...9).map {
            LiveItem(id: "w\($0)", project: "trantor", title: "Wait \($0)", state: "done", mark: "waits")
        }
        let doneWaiting = (1...2).map {
            LiveItem(id: "wd\($0)", project: "trantor", title: "Wait Done \($0)", state: "done", mark: "waits", putAway: doneStamp)
        }
        // 6 running in Now, 40 active in New, 38 more on Done (40 total on Done while hub only returns 6).
        let running = (1...6).map {
            LiveItem(id: "r\($0)", project: "trantor", title: "Run \($0)", state: "running")
        }
        let fresh = (1...40).map {
            LiveItem(id: "n\($0)", project: "trantor", title: "New \($0)", state: "done")
        }
        let extraDone = (1...38).map {
            LiveItem(id: "d\($0)", project: "trantor", title: "Done \($0)", state: "done", putAway: doneStamp)
        }
        hub.liveItemsData = activeWaiting + doneWaiting + running + fresh + extraDone
        let store = LiveStore(api: hub)

        await store.refresh(project: "trantor")

        let waitSlice = LiveStore.sectionSlice(store.waitingItems, expanded: false, searching: false)
        XCTAssertEqual(waitSlice.total, 9)
        XCTAssertEqual(waitSlice.shown.count, 5)
        XCTAssertEqual(waitSlice.more, 4)

        let waitExpanded = LiveStore.sectionSlice(store.waitingItems, expanded: true, searching: false)
        XCTAssertEqual(waitExpanded.shown.count, 9)
        XCTAssertEqual(waitExpanded.more, 0)

        let nowSlice = LiveStore.sectionSlice(store.runningItems, expanded: false, searching: false)
        XCTAssertEqual(nowSlice.total, 6)
        XCTAssertEqual(nowSlice.shown.count, 5)
        XCTAssertEqual(nowSlice.more, 1)

        let newSlice = LiveStore.sectionSlice(store.newItems, expanded: false, searching: false)
        XCTAssertEqual(newSlice.total, 40)
        XCTAssertEqual(newSlice.shown.count, 5)
        XCTAssertEqual(newSlice.more, 35)

        // Done total is 40 even though hub only returned first page of 6 items.
        XCTAssertEqual(store.doneItems.count, 6)
        XCTAssertEqual(store.doneTotal, 40)
        XCTAssertEqual(store.doneFilteredTotal, 40)

        // Searching Done does not overwrite the main Done, 40 count.
        await store.searchDone(query: "Wait Done")
        XCTAssertEqual(store.doneFilteredTotal, 2)
        XCTAssertEqual(store.doneTotal, 40)
    }

    func testApproveSendsPlainTitleWithoutTag() async {
        let hub = StubHub()
        let item = LiveItem(id: "logo-2", project: "trantor", title: "Logo sketch, first round", state: "done", mark: "waits")
        hub.liveItemsData = [item]
        let store = LiveStore(api: hub)

        await store.refresh(project: "trantor")
        _ = await store.approve(item)
        XCTAssertTrue(hub.calls.contains("prompt:trantor:Looks good: Logo sketch, first round"))
        XCTAssertFalse(hub.calls.contains(where: { $0.contains("[live:") }))
    }

    func testDoneHasNewTracksNewSincePutAwayBeyondFirstPageAndClearsOnceOpened() async {
        let hub = StubHub()
        hub.liveDonePageLimit = 1
        let doneStamp = LivePutAway(by: "owner", at: 1000, reason: .putAway)
        let older = LiveItem(id: "d-old", project: "trantor", title: "Older done", state: "done", seen: true, putAway: doneStamp)
        let updated = LiveItem(id: "d-new", project: "trantor", title: "Updated put away", state: "done", seen: false, newSincePutAway: 1, putAway: doneStamp)
        hub.liveItemsData = [older, updated]
        let store = LiveStore(api: hub)

        await store.refresh(project: "trantor")
        XCTAssertEqual(store.doneItems.count, 1)
        XCTAssertEqual(store.doneTotal, 2)
        XCTAssertTrue(store.doneHasNew, "Done, N dot must appear even when the updated item is beyond page 1")

        await store.markSeen(updated)
        XCTAssertFalse(store.doneHasNew, "Done, N dot must clear once the new version was opened")
    }
}
