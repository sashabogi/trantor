import SwiftUI
import TrantorCore
import TrantorStore
import XCTest
@testable import Features

/// Usage reads every kind of budget the hub's capacity read carries and never reports a provider
/// the hub has a number for as unavailable.
@MainActor
final class IOSUsageTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 1_800_000_000)
    private var nowMs: Double { now.timeIntervalSince1970 * 1000 }

    private func capacity() throws -> CapacityResponse {
        let json = """
        {"ts": \(nowMs), "budgets": {"providers": [
          {"provider":"codex","label":"Codex","kind":"windows","ok":true,"machine":"MacBook-Example","ageMs":240000,"plan":"pro",
           "windows":[{"name":"5h","usedPct":12,"resetsAt":\(nowMs + 2 * 3_600_000)},{"name":"7d","usedPct":87,"resetsAt":\(nowMs + 44 * 3_600_000)}],"low":true},
          {"provider":"claude","label":"Claude","kind":"windows","ok":true,"machine":"MacBook-Example","ageMs":240000,"plan":"max",
           "windows":[{"name":"7d","usedPct":32,"resetsAt":\(nowMs + 30 * 3_600_000)},{"name":"Fable","usedPct":10,"resetsAt":null},
                      {"name":"5h","usedPct":96,"resetsAt":\(nowMs - 60_000)}],"low":false},
          {"provider":"openrouter","label":"OpenRouter","kind":"prepaid","ok":true,"machine":"MacBook-Example","ageMs":2700000,
           "remaining":17.25,"currency":"USD","low":false},
          {"provider":"kimi","label":"Kimi","kind":"quota","ok":true,"machine":"Mac-Studio","ageMs":60000,"remainingPct":100,"low":false},
          {"provider":"glm","label":"GLM","kind":"quota","ok":true,"machine":"Mac-Studio","ageMs":60000,"plan":"Coding Pro",
           "remainingPct":0,"resetTime":\(nowMs + 33 * 3_600_000),"low":true},
          {"provider":"qwen","label":"Qwen","kind":"quota","ok":false,"error":"timeout","machine":"Mac-Studio","ageMs":60000,"remainingPct":0,"low":false},
          {"provider":"newco","label":"NewCo","kind":"credits-v2","ok":true,"machine":"","ageMs":null,"windows":"none","low":"maybe"}
        ], "stale": false},
        "burn": {"windows": {"1h": {"bySeat": [{"persona":"codex-9","project":"trantor","turns":1,"tokens":10}]},
          "24h": {"turns": 9, "bySeat": [
            {"persona":"kimi-10","project":"trantor","agent":"kimi","turns":3,"tokens":120000},
            {"persona":"codex-9","project":"trantor","agent":"codex","turns":6,"tokens":"1840000"}]}}},
        "machines": [], "seats": [], "somethingNew": {"a": 1}}
        """
        return try JSONDecoder().decode(CapacityResponse.self, from: Data(json.utf8))
    }

    private func provider(_ name: String) throws -> UsageProvider {
        try XCTUnwrap(capacity().providers.first { $0.provider == name })
    }

    func testEveryKindOfBudgetIsRead() throws {
        let response = try capacity()
        XCTAssertEqual(response.providers.count, 7)
        XCTAssertEqual(response.lastDay.map(\.persona), ["kimi-10", "codex-9"])
        XCTAssertEqual(response.lastDay.last?.tokens, 1_840_000, "a number sent as text is still a number")

        let codex = try provider("codex")
        XCTAssertEqual(UsageReading.headline(codex, now: now), "87% used", "the window nearest its limit leads")
        XCTAssertEqual(UsageReading.resetText(codex, now: now), "resets in 44h")
        XCTAssertEqual(UsageReading.otherWindows(codex, now: now), "5h 12%")
        XCTAssertEqual(UsageReading.state(codex, now: now), .low)
        XCTAssertEqual(UsageReading.plan(codex), "pro · Subscription")
        XCTAssertEqual(UsageReading.line(codex, now: now), "Codex 87% used · resets in 44h")

        let claude = try provider("claude")
        XCTAssertEqual(UsageReading.headline(claude, now: now), "32% used", "a window whose reset has passed does not lead")
        XCTAssertEqual(UsageReading.otherWindows(claude, now: now), "Fable 10%")
        XCTAssertEqual(UsageReading.state(claude, now: now), .ok)

        let openrouter = try provider("openrouter")
        XCTAssertTrue(UsageReading.headline(openrouter, now: now).contains("17.25"))
        XCTAssertTrue(UsageReading.headline(openrouter, now: now).hasSuffix("left"))
        XCTAssertNil(UsageReading.usedPercent(openrouter, now: now), "a prepaid balance has no bar")
        XCTAssertEqual(UsageReading.plan(openrouter), "API · metered")
        XCTAssertNil(UsageReading.resetText(openrouter, now: now))

        XCTAssertEqual(UsageReading.headline(try provider("kimi"), now: now), "0% used")
        XCTAssertEqual(UsageReading.state(try provider("kimi"), now: now), .ok)

        let glm = try provider("glm")
        XCTAssertEqual(UsageReading.headline(glm, now: now), "100% used")
        XCTAssertEqual(UsageReading.state(glm, now: now), .out)
        XCTAssertEqual(UsageReading.resetText(glm, now: now), "resets in 33h")
    }

    func testAProviderWithANumberIsNeverUnavailable() throws {
        for p in try capacity().providers {
            let text = UsageCard.accessibilityText(p, takenAt: now, now: now)
            XCTAssertFalse(text.localizedCaseInsensitiveContains("unavailable"), text)
        }
        let qwen = try provider("qwen")
        XCTAssertEqual(UsageReading.headline(qwen, now: now), "100% used", "a failed check keeps the last number the hub has")
        let unknown = try provider("newco")
        XCTAssertEqual(UsageReading.headline(unknown, now: now), "No data from this machine yet")
        XCTAssertNil(UsageReading.state(unknown, now: now), "no reading, no state")
        XCTAssertEqual(UsageReading.plan(unknown), "credits-v2", "an unknown kind is shown as sent")
        XCTAssertFalse(unknown.low)
    }

    func testAgeAndSourceAreShownAndOldReadingsMarked() throws {
        let codex = try provider("codex")
        XCTAssertEqual(UsageReading.source(codex, takenAt: now.addingTimeInterval(-240), now: now), "From MacBook-Example · 4m old")
        XCTAssertFalse(UsageReading.isOld(takenAt: now.addingTimeInterval(-29 * 60), now: now))
        XCTAssertTrue(UsageReading.isOld(takenAt: now.addingTimeInterval(-31 * 60), now: now))
        XCTAssertTrue(UsageCard.accessibilityText(codex, takenAt: now.addingTimeInterval(-45 * 60), now: now).contains("Older than 30 minutes"))
        XCTAssertEqual(UsageReading.source(try provider("newco"), takenAt: nil, now: now), "")
        XCTAssertEqual(UsageReading.tokens(1_840_000), "1.8M")
        XCTAssertEqual(UsageReading.tokens(120_000), "120k")
        XCTAssertEqual(UsageReading.tokens(950), "950")
    }

    func testStoreOrdersSeatsKeepsRowsAcrossIdenticalPollsAndNamesTheWorstProvider() async throws {
        let hub = StubHub()
        let response = try capacity()
        hub.usageData = response.providers.map { p in var live = p; live.windows = p.windows.map { w in
            var window = w; if let reset = w.resetsAt { window.resetsAt = reset - nowMs + Date().timeIntervalSince1970 * 1000 }; return window
        }; if let reset = p.resetTime { live.resetTime = reset - nowMs + Date().timeIntervalSince1970 * 1000 }; return live }
        hub.usageSeatsData = response.lastDay
        let model = AppModel(stub: hub, identity: "ios-user", demo: true)
        XCTAssertNil(model.usage.attention())
        await model.usage.refresh()
        XCTAssertEqual(model.usage.lastDay.map(\.persona), ["codex-9", "kimi-10"], "busiest first")
        XCTAssertEqual(model.usage.providers.map(\.provider), ["claude", "codex", "glm", "kimi", "newco", "openrouter", "qwen"])
        XCTAssertEqual(model.usage.attention()?.provider, "glm", "out comes before low")
        let taken = model.usage.observed
        XCTAssertEqual(try XCTUnwrap(taken["openrouter"]).timeIntervalSinceNow, -2700, accuracy: 5)
        XCTAssertNil(taken["newco"])
        // The same readings a few seconds later: the hub's ages have grown, nothing on screen is replaced.
        hub.usageData = hub.usageData.map { p in var later = p; later.ageMs = p.ageMs.map { $0 + 4000 }; return later }
        await model.usage.refresh()
        XCTAssertEqual(model.usage.observed, taken)
        // A fresh reading from the machine is taken up.
        hub.usageData = hub.usageData.map { p in var fresh = p; if p.provider == "openrouter" { fresh.ageMs = 1000; fresh.remaining = 16 }; return fresh }
        await model.usage.refresh()
        XCTAssertEqual(try XCTUnwrap(model.usage.observed["openrouter"]).timeIntervalSinceNow, -1, accuracy: 5)
        XCTAssertEqual(model.usage.providers.first { $0.provider == "openrouter" }?.remaining, 16)
        XCTAssertEqual(hub.calls.filter { $0 == "capacity" }.count, 3)
    }

    /// A hub that does not offer the capacity read to this device still has the balances read.
    func testBalancesStandInWhereCapacityIsRefused() async {
        let hub = StubHub()
        hub.capacityError = .forbidden("not offered here")
        hub.balancesData = [
            BalanceEntry(provider: "codex", label: "Codex", kind: "windows", plan: "pro", low: true,
                         windows: [BalanceWindow(name: "7d", usedPct: 87, resetsAt: Date().timeIntervalSince1970 * 1000 + 44 * 3_600_000)]),
            BalanceEntry(provider: "openrouter", label: "OpenRouter", kind: "prepaid", remaining: 17.25),
        ]
        let model = AppModel(stub: hub, identity: "ios-user", demo: true)
        await model.usage.refresh()
        XCTAssertNil(model.usage.freshness.failure)
        XCTAssertEqual(model.usage.providers.map(\.provider), ["codex", "openrouter"])
        XCTAssertEqual(UsageReading.headline(model.usage.providers[0]), "87% used")
        XCTAssertEqual(UsageReading.state(model.usage.providers[0]), .low)
        XCTAssertEqual(model.usage.lastDay, [])
        XCTAssertTrue(model.usage.reduced, "the screen says which numbers are missing")
        XCTAssertEqual(model.usage.observed, [:], "the balances read carries no age, so none is shown")
        XCTAssertEqual(UsageReading.source(model.usage.providers[0], takenAt: model.usage.observed["codex"]), "")
        for missing in ["machine", "how old", "last 24 hours"] { XCTAssertTrue(UsageContent.reducedNote.contains(missing), missing) }
        hub.capacityError = .offline(op: nil)
        await model.usage.refresh()
        XCTAssertNotNil(model.usage.freshness.failure, "a hub that does not answer is a failure, not a reason to ask again")
        XCTAssertEqual(hub.calls.filter { $0 == "balances" }.count, 1)
        XCTAssertTrue(model.usage.reduced, "a failed poll leaves what is on screen as it was read")
        hub.capacityError = nil
        hub.usageData = [UsageProvider(provider: "codex", label: "Codex", kind: "windows", machine: "MacBook-Example", ageMs: 60_000)]
        await model.usage.refresh()
        XCTAssertFalse(model.usage.reduced, "the full read takes over when the hub offers it")
        XCTAssertNotNil(model.usage.observed["codex"])
    }

    /// Fleet > Usage, Now with the line for the provider that ran out, and Usage on a hub that offers
    /// balances only, drawn in the real window and kept with the result. In a checkout that has an
    /// output folder they are also written there as 1x PNGs.
    func testUsageScreensDrawWithAndWithoutTheCapacityRead() async throws {
        let full = AppModel(stub: DemoData.hub(), identity: "ios-user", demo: true)
        await full.refreshAll()
        await full.usage.refresh()
        XCTAssertFalse(full.usage.reduced)
        full.selection = .cost
        try await draw(full, name: "fleet-usage")
        full.selection = .decisions
        XCTAssertEqual(full.usage.attention()?.provider, "glm")
        try await draw(full, name: "now-low-line")

        let hub = DemoData.hub()
        hub.capacityError = .notFound("not found")
        hub.balancesData = hub.usageData.map { p in
            BalanceEntry(provider: p.provider, label: p.label, kind: p.kind, plan: p.plan, ok: p.ok, remaining: p.remaining,
                         remainingPct: p.remainingPct, currency: p.currency, low: p.low, resetTime: p.resetTime, windows: p.windows)
        }
        let balancesOnly = AppModel(stub: hub, identity: "ios-user", demo: true)
        await balancesOnly.refreshAll()
        await balancesOnly.usage.refresh()
        XCTAssertTrue(balancesOnly.usage.reduced)
        XCTAssertEqual(balancesOnly.usage.providers.count, hub.usageData.count)
        balancesOnly.selection = .cost
        try await draw(balancesOnly, name: "fleet-usage-balances-only")
    }

    private func draw(_ model: AppModel, name: String) async throws {
        let previous = TestWindow.keyWindow
        let window = TestWindow.make()
        window.rootViewController = UIHostingController(rootView: RootView().environment(model).trantorTheme())
        window.makeKeyAndVisible()
        defer { window.isHidden = true; window.rootViewController = nil; previous?.makeKeyAndVisible(); model.stopFeed() }
        try await Task.sleep(for: .milliseconds(1500))
        window.layoutIfNeeded()
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        var drawn = false
        let image = UIGraphicsImageRenderer(bounds: window.bounds, format: format).image { _ in
            drawn = window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
        }
        XCTAssertTrue(drawn, "\(name): the window did not draw")
        let attachment = XCTAttachment(image: image)
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
        // FeaturesTests/Tests/Features/Packages/ios/<checkout>
        let checkout = (0..<6).reduce(URL(fileURLWithPath: #filePath)) { url, _ in url.deletingLastPathComponent() }
        let out = checkout.appendingPathComponent(".agent-bus-out")
        guard FileManager.default.fileExists(atPath: out.path) else { return }
        let frames = out.appendingPathComponent("15004-frames")
        try FileManager.default.createDirectory(at: frames, withIntermediateDirectories: true)
        try XCTUnwrap(image.pngData()).write(to: frames.appendingPathComponent(name + ".png"))
    }

    func testFleetThirdSegmentIsUsageAndNowLineOpensIt() async {
        let model = DemoData.model()
        await model.usage.refresh()
        XCTAssertEqual(AppSection.cost.title, "Usage")
        let attention = model.usage.attention()
        XCTAssertEqual(attention?.provider, "glm")
        XCTAssertTrue(UsageReading.line(attention ?? UsageProvider(provider: "")).hasPrefix("GLM 100% used · resets in 33h"))
        model.selection = .cost
        XCTAssertEqual(model.destination, .fleet)
        XCTAssertEqual(model.fleetSegment, .cost)
    }
}
