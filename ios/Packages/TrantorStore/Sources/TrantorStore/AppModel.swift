import Foundation
import HubClient
import Observation
import TrantorCore

/// Owns every store and points them at the paired hub.
@MainActor @Observable
public final class AppModel {
    public let settings: SettingsStore
    public let decisions: DecisionsStore
    public let projects: ProjectsStore
    public let board: BoardStore
    public let feed: FeedStore
    public let inbox: InboxStore
    public let fleet: FleetStore
    public let cost: CostStore
    public let usage: UsageStore
    public let live: LiveStore
    public let push = PushRegistration()

    /// The visible destination: one of the four phone tabs, or the matching sidebar row on iPad.
    public var destination: AppDestination = .now
    /// Which Activity segment shows: Events (the old Feed) or Messages (the old Inbox).
    public var activitySegment: ActivitySegment = .events
    /// Which Fleet segment a route asked for; Cost stays inside Fleet.
    public var fleetSegment: FleetSegment = .seats
    /// Settings: a sheet on the phone, the sidebar's foot destination on iPad.
    public var settingsSelected = false
    /// The decision a route or tap selected; I4's Now detail reads it and falls back when it is gone.
    public var selectedDecision: String?
    /// The Fleet seat a route selected.
    public var selectedSeat: String?
    /// The Activity Messages thread (its counterpart) a route selected.
    public var selectedThread: String?
    /// A route that arrived before the app was ready (unpaired, reconnecting); applied once it is.
    public private(set) var pendingTarget: AppTarget?

    /// The legacy route view of `destination`. Writing an old `decisions`, `feed`, `inbox`, `cost`
    /// or `settings` value lands on its place in the four-destination layout.
    public var selection: AppSection {
        get {
            switch destination {
            case .now: return .decisions
            case .projects: return .projects
            case .fleet: return fleetSegment == .cost ? .cost : .fleet
            case .activity: return activitySegment == .events ? .feed : .inbox
            }
        }
        set { route(newValue) }
    }
    /// A trantor://enroll link that arrived before pairing; the pairing screen consumes it.
    public var pendingLink: PairingLink?
    /// Keeps the pairing screen up after a successful pair so the person sees health and scope first.
    public var showPairingSummary = false
    /// A project screen to open on its own (debug `-project <name>`, and later deep links).
    public var openProject: String?
    /// The segment that screen opens on (chat, board, crew); consumed once.
    public var openProjectSection: String?
    /// Running on canned data (previews, the `-demo` launch flag): no hub, no pairing.
    public private(set) var isDemo = false

    /// Paired with a hub, or running the demo.
    public var isReady: Bool { settings.isPaired || isDemo }

    public private(set) var isUnpairing = false
    public var unregisterDevice: (() async throws -> Void)?
    private let authenticator: any Authenticator
    private let cache: StoreCache
    private var client: HubServing?
    private var crews: [String: CrewStore] = [:]
    private var chats: [String: ChatStore] = [:]
    @ObservationIgnored private var widgetSyncStarted = false

    public init(settings: SettingsStore = SettingsStore(), cache: StoreCache = .default,
                authenticator: any Authenticator = DeviceAuthenticator()) {
        self.authenticator = authenticator
        self.settings = settings; self.cache = cache
        decisions = DecisionsStore(cache: cache, authenticator: authenticator)
        decisions.requiresAuthentication = { [weak settings] in settings?.requireBiometrics ?? true }
        projects = ProjectsStore(cache: cache)
        board = BoardStore(cache: cache)
        feed = FeedStore(cache: cache)
        inbox = InboxStore(cache: cache)
        fleet = FleetStore(cache: cache)
        cost = CostStore(cache: cache); usage = UsageStore(cache: cache)
        live = LiveStore()
        if settings.isPaired { destination = .projects; connect() }
    }

    /// Previews and tests: every store talks to `hub`.
    public init(stub hub: HubServing, identity: String = "ios-preview", demo: Bool = false,
                authenticator: any Authenticator = DeviceAuthenticator()) {
        self.authenticator = authenticator
        isDemo = demo
        if demo { destination = .projects }
        settings = SettingsStore(defaults: UserDefaults(suiteName: "preview-\(UUID().uuidString)") ?? .standard, keyStore: InMemoryKeyStore())
        cache = StoreCache(directory: nil)
        decisions = DecisionsStore(cache: cache, authenticator: authenticator); projects = ProjectsStore(cache: cache); board = BoardStore(cache: cache)
        feed = FeedStore(cache: cache); inbox = InboxStore(cache: cache); fleet = FleetStore(cache: cache); cost = CostStore(cache: cache); usage = UsageStore(cache: cache); live = LiveStore()
        decisions.requiresAuthentication = { [weak settings] in settings?.requireBiometrics ?? true }
        bind(hub, identity: identity)
    }

    /// Build the client from the stored key and point every store at it.
    public func connect() {
        guard let api = settings.makeClient() else { return }
        bind(api, identity: settings.identityName)
    }

    func bind(_ api: HubServing, identity: String) {
        client = api
        decisions.api = api; decisions.identity = identity
        projects.api = api
        board.api = api; board.identity = identity
        feed.api = api
        inbox.api = api; inbox.identity = identity
        fleet.api = api
        cost.api = api
        usage.api = api
        live.api = api
        for chat in chats.values { chat.api = api; chat.hubURL = settings.hubURL }
        for crew in crews.values { crew.api = api }
    }

    public func crew(project: String) -> CrewStore {
        if let store = crews[project] { return store }
        let store = CrewStore(project: project, fleet: fleet, api: client, authenticator: authenticator)
        store.requiresAuthentication = { [weak settings] in settings?.requireBiometrics ?? true }
        store.mayControl = { [weak self] in
            guard let self else { return false }
            return self.isDemo || (self.settings.isPaired && CrewStore.allowsControl(scopes: self.settings.scopes, project: project))
        }
        crews[project] = store
        return store
    }

    public func chat(project: String) -> ChatStore {
        if let store = chats[project] { return store }
        let store = ChatStore(project: project, api: client, cache: cache, authenticator: authenticator)
        store.hubURL = settings.hubURL
        store.requiresAuthentication = { [weak settings] in settings?.requireBiometrics ?? true }
        store.mayWrite = { [weak self] in
            guard let self else { return false }
            return self.isDemo || (self.settings.isPaired && ChatStore.allowsWriting(scopes: self.settings.scopes, project: project))
        }
        store.mayControl = { [weak self] in
            guard let self else { return false }
            return self.isDemo || (self.settings.isPaired && CrewStore.allowsControl(scopes: self.settings.scopes, project: project))
        }
        chats[project] = store
        return store
    }

    /// Projects whose session is stopped at a terminal prompt, by project name. Now shows these
    /// beside the decisions, so a blocked session is visible without opening its chat (#15026).
    public var promptChats: [ChatStore] {
        chats.values.filter { $0.snapshot.prompt != nil && $0.hasLiveSnapshot }.sorted { $0.project < $1.project }
    }

    public var questionChats: [ChatStore] {
        chats.values.filter { !$0.pendingQuestions.isEmpty }.sorted { $0.project < $1.project }
    }

    public var needsYouCount: Int {
        decisions.pendingCount + promptChats.count + questionChats.reduce(0) { $0 + $1.pendingQuestions.count }
    }

    /// Reads every known project's chat once so a pending prompt is found for projects whose
    /// chat was never opened. After this the live feed's chat signals keep each store current.
    public func refreshPrompts() async {
        guard isConnected else { return }
        await withTaskGroup(of: Void.self) { group in
            for project in projects.projects.map(\.project) where !project.isEmpty {
                let store = chat(project: project)
                group.addTask { await store.refresh() }
            }
        }
    }

    private func refreshChat(_ signal: ChatSignal?) {
        let stores = signal.map { chats[$0.project].map { [$0] } ?? [] } ?? Array(chats.values)
        for store in stores { Task { await store.refresh() } }
        let crewStores = signal.map { crews[$0.project].map { [$0] } ?? [] } ?? Array(crews.values)
        for store in crewStores { Task { await store.refreshCommands() } }
    }

    public var isConnected: Bool { client != nil }

    // MARK: Navigation hooks

    /// Go to `target`, or hold it until the app is ready so pairing or a reconnect does not drop it.
    public func open(_ target: AppTarget) {
        guard isReady else { pendingTarget = target; return }
        pendingTarget = nil
        switch target {
        case .section(let section):
            route(section)
        case .decision(let id):
            settingsSelected = false
            destination = .now
            selectedDecision = id
        case .project(let name, let section):
            settingsSelected = false
            destination = .projects
            openProject = name
            openProjectSection = section
        case .seat(let name):
            settingsSelected = false
            destination = .fleet
            fleetSegment = .seats
            selectedSeat = name
        case .thread(let counterpart):
            settingsSelected = false
            destination = .activity
            activitySegment = .messages
            selectedThread = counterpart
        }
    }

    /// Apply a route held while the app was not ready. Returns whether one was applied.
    @discardableResult
    public func resumePendingTarget() -> Bool {
        guard isReady, let target = pendingTarget else { return false }
        open(target)
        return true
    }

    /// The routed item has gone (decided elsewhere, project removed): show Now rather than a dead screen.
    public func fallBackToNow() {
        settingsSelected = false
        selectedDecision = nil
        destination = .now
    }

    private func route(_ section: AppSection) {
        if section == .settings { settingsSelected = true; return }
        settingsSelected = false
        destination = section.destination
        switch section {
        case .feed, .activity: activitySegment = .events
        case .inbox: activitySegment = .messages
        case .fleet: fleetSegment = .seats
        case .cost: fleetSegment = .cost
        default: break
        }
    }

    /// Register this phone's APNs token through the same client every store uses, whatever
    /// built it. The outcome shows in Settings instead of a log line nobody reads (#14852).
    public func registerPush(token: String?, environment: String, bundleId: String) async {
        guard !isUnpairing else { return }
        await push.register(token: token, client: client ?? settings.makeClient(), hub: settings.hubURL,
                            environment: environment, bundleId: bundleId,
                            name: settings.identityName, mutedProjects: settings.mutedProjects)
    }

    public func unregisterPush(token: String?) async throws {
        await push.settle()
        guard let token, let api = client ?? settings.makeClient() else { return }
        try await api.unregisterDevice(apnsToken: token)
    }

    /// The hub's public https address, offered when the paired hub is a tailnet (http 100.x) one
    /// and its `/health` advertises a `publicUrl`. Nil when there is nothing to gain.
    public func publicHubURL() async -> URL? {
        guard let current = settings.hubURL, HubNetwork.needsTailscale(current), let client,
              let health = try? await client.health(),
              let raw = health.publicUrl, !raw.isEmpty,
              let url = SettingsStore.normalizeHub(raw), url.scheme?.lowercased() == "https" else { return nil }
        return url
    }

    /// Move the pairing to the hub's public address, but only after the probe (a `/health` call
    /// against that address) answers — a failed probe leaves the pairing untouched. The key and
    /// identity carry over; stores re-bind to a fresh client and cached snapshots are cleared.
    @discardableResult
    public func switchHub(to url: URL, probe: (URL) async throws -> Void) async -> Bool {
        do { try await probe(url) } catch { return false }
        // the live feed holds a stream to the old address: stop it before the switch, restart after
        let feeding = feed.isRunning
        stopFeed()
        settings.setHub(url)
        cache.clear()
        connect()
        if feeding { startFeed() }
        return true
    }

    public func refreshLiveUsage() async {
        async let seats: Void = fleet.refresh()
        async let leases: Void = projects.refresh()
        _ = await (seats, leases)
        let rows = LiveUsageSeat.ordered(peers: fleet.peers, projects: projects.projects)
        await usage.refreshMachines(Set(rows.map { $0.peer.machine }))
    }

    public func refreshAll() async {
        // calibrates the signing clock before anything else, and remembers the public address
        if let health = try? await client?.health() {
            if let raw = health.publicUrl, let url = SettingsStore.normalizeHub(raw), url.scheme == "https" {
                settings.knownPublicHub = url
            }
        } else if await moveToKnownPublicHub() {
            _ = try? await client?.health()
        }
        async let a: Void = decisions.refresh()
        async let b: Void = projects.refresh()
        async let c: Void = inbox.refresh()
        async let d: Void = fleet.refresh()
        async let e: Void = cost.refresh()
        async let f: Void = feed.refresh()
        async let g: Void = usage.refresh()
        async let h: Void = live.refresh()
        _ = await (a, b, c, d, e, f, g, h)
        await refreshPrompts()
    }

    /// Start the live feed. Needs the concrete hub address and key, so it only works on a paired model.
    public func startFeed() {
        guard let url = settings.hubURL, let signer = settings.signer(), let client else { return }
        let stream = EventStream(baseURL: url, signer: signer, api: client, sessionName: settings.identityName)
        feed.start(updates: { stream.updates(since: $0) }, onChat: { [weak self] signal in self?.refreshChat(signal) })
    }

    public func stopFeed() { feed.stop() }

    // MARK: Widget snapshot

    /// Writes the home-screen widget's snapshot now and re-writes it whenever the decisions
    /// queue changes. Call once from the app root; a no-op after the first call.
    public func startWidgetSnapshotSync() {
        guard !widgetSyncStarted else { return }
        widgetSyncStarted = true
        publishWidgetSnapshot()
        trackDecisionsForWidget()
    }

    /// Snapshot the current queue into the App Group container and reload the widget timeline.
    public func publishWidgetSnapshot() {
        // unpaired: no snapshot, so the widget says "Not paired" rather than "0 waiting"
        guard isReady else { WidgetSnapshotStore().clearAndReload(); return }
        WidgetSnapshotStore().publish(.derive(from: decisions.items, freshness: decisions.freshness, privatePreviews: settings.privatePreviews))
    }

    private func trackDecisionsForWidget() {
        withObservationTracking {
            _ = decisions.items
            _ = decisions.freshness
            _ = settings.privatePreviews
            _ = settings.isPaired
        } onChange: { [weak self] in
            Task { @MainActor in
                guard let self else { return }
                self.publishWidgetSnapshot()
                self.trackDecisionsForWidget()
            }
        }
    }

    /// Forgetting the hub always works, even when the hub can't be reached: telling it to stop
    /// pushing is best effort, and a later pair from this phone replaces the old registration.
    /// The paired (tailnet) hub didn't answer: if a public address is known and answers, move there.
    /// Same key, no re-pair. Returns whether it moved.
    public func moveToKnownPublicHub(probe: ((URL) async throws -> Void)? = nil) async -> Bool {
        guard let current = settings.hubURL, HubNetwork.needsTailscale(current),
              let target = settings.knownPublicHub, target != current else { return false }
        let check = probe ?? { url in
            var req = URLRequest(url: url.appendingPathComponent("health")); req.timeoutInterval = 5
            let (_, response) = try await URLSession.shared.data(for: req)
            guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw HubError.offline(op: nil) }
        }
        return await switchHub(to: target, probe: check)
    }

    public func unpair() async {
        guard !isUnpairing else { return }
        isUnpairing = true
        defer { isUnpairing = false }
        // Telling the hub to stop pushing is best effort and gets 3 seconds: with Tailscale off a
        // tailnet hub never answers, and waiting out the network timeout froze the button.
        if let unregister = unregisterDevice {
            let work = Task { @MainActor in
                do { try await unregister() }
                catch { settings.systemSurfaceError = "Local pairing removed. Hub unregister failed: " + error.localizedDescription }
            }
            let deadline = Task { try? await Task.sleep(nanoseconds: 3_000_000_000); work.cancel() }
            await work.value
            deadline.cancel()
        }
        feed.stop()
        settings.unpair()
        client = nil
        for chat in chats.values { chat.disconnect() }
        chats.removeAll()
        for crew in crews.values { crew.disconnect() }
        crews.removeAll()
        decisions.api = nil; projects.api = nil; board.api = nil; feed.api = nil
        inbox.api = nil; fleet.api = nil; cost.api = nil; live.api = nil
        cache.clear()
        WidgetSnapshotStore().clearAndReload()
    }
}

/// Every route the app has accepted. `decisions`, `feed`, `inbox`, `cost` and `settings` are the
/// pre-#14970 raw values that links, launch arguments and notifications still use; `now` and
/// `activity` name the new destinations directly.
public enum AppSection: String, CaseIterable, Identifiable, Sendable {
    case decisions, projects, feed, inbox, fleet, cost, settings, now, activity
    public var id: String { rawValue }
    /// The four destinations as routes, in tab order.
    public static let tabs: [AppSection] = [.now, .projects, .fleet, .activity]
    /// Where this route lands. Settings has no destination of its own; it opens over Now.
    public var destination: AppDestination {
        switch self {
        case .decisions, .now, .settings: return .now
        case .projects: return .projects
        case .fleet, .cost: return .fleet
        case .feed, .inbox, .activity: return .activity
        }
    }
    public var title: String {
        switch self {
        case .decisions, .now: return "Now"
        case .projects: return "Projects"
        case .feed: return "Events"
        case .inbox: return "Messages"
        case .fleet: return "Fleet"
        case .cost: return "Usage"
        case .settings: return "Settings"
        case .activity: return "Activity"
        }
    }
    public var systemImage: String {
        switch self {
        case .settings: return "gearshape"
        case .cost: return "gauge.with.dots.needle.33percent"
        default: return destination.systemImage
        }
    }
}

/// The four places the app has: phone tabs, the open-Duo rail and the iPad sidebar's top rows.
public enum AppDestination: String, CaseIterable, Identifiable, Sendable {
    case now, projects, fleet, activity
    public var id: String { rawValue }
    public var title: String {
        switch self {
        case .now: return "Now"
        case .projects: return "Projects"
        case .fleet: return "Fleet"
        case .activity: return "Activity"
        }
    }
    public var systemImage: String {
        switch self {
        case .now: return "checkmark.seal"
        case .projects: return "square.stack.3d.up"
        case .fleet: return "person.3"
        case .activity: return "bubble.left.and.text.bubble.right"
        }
    }
    /// Only Now carries a badge: the count of decisions that need you. Activity keeps unread
    /// inside Messages instead of adding a second badge.
    public func badge(needsYou: Int) -> Int { self == .now ? max(0, needsYou) : 0 }
}

public enum ActivitySegment: String, CaseIterable, Sendable {
    case events, messages
    public var title: String { self == .events ? "Events" : "Messages" }
}

public enum FleetSegment: String, CaseIterable, Sendable {
    case seats, machines, cost
}

/// A place a link, notification or widget can name exactly.
public enum AppTarget: Equatable, Sendable {
    case section(AppSection)
    case decision(String)
    case project(String, section: String? = nil)
    case seat(String)
    case thread(String)
}
