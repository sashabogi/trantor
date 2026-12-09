import ActivityKit
import Foundation
import HubClient
import Observation
import TrantorStore

/// Serializes rotations/unregisters, including a token delivered while a previous POST is pending.
@MainActor
final class FleetActivityRegistration {
    private var work: Task<Void, Never>?
    private var accepted: [String: String] = [:]
    private let defaults: UserDefaults
    private let key = "fleetActivityTokens"
    var report: (String) -> Void = { _ in }
    init(defaults: UserDefaults = .standard) { self.defaults = defaults }
    var tokens: [String: String] { defaults.dictionary(forKey: key) as? [String: String] ?? [:] }

    func register(id: String, token: String, api: HubServing) async {
        let previous = work
        let task = Task { @MainActor in
            await previous?.value
            guard self.accepted[id] != token else { return }
            // Keep failed registrations too: relaunch can retry or unregister the exact token.
            var saved = self.tokens; saved[id] = token; self.defaults.set(saved, forKey: self.key)
            do {
                try await api.registerLiveActivity(activityId: id, pushToken: token)
                self.accepted[id] = token
            }
            catch { self.report("Live Activity registration failed: " + error.localizedDescription) }
        }
        work = task
        await task.value
    }

    func unregister(id: String, api: HubServing) async {
        let previous = work
        let task = Task { @MainActor in
            await previous?.value
            guard let token = self.tokens[id] else { return }
            do {
                try await api.unregisterLiveActivity(activityId: id, pushToken: token)
                self.accepted[id] = nil
                var saved = self.tokens; saved[id] = nil; self.defaults.set(saved, forKey: self.key)
            } catch { self.report("Live Activity unregister failed: " + error.localizedDescription) }
        }
        work = task
        await task.value
    }

    func clearLocal() { defaults.removeObject(forKey: key); accepted.removeAll() }
}

@MainActor
final class FleetActivityCoordinator {
    weak var model: AppModel?
    private let registration = FleetActivityRegistration()
    private var tokenTasks: [String: Task<Void, Never>] = [:]
    private var stateTasks: [String: Task<Void, Never>] = [:]
    private var observing = false
    private var reconciling = false
    private var revision = 0
    private var suppressedUntilIdle = false
    private var lastLocal: FleetActivityState?

    func start(model: AppModel) {
        self.model = model
        registration.report = { [weak model] message in model?.settings.systemSurfaceError = message }
        if !observing { observing = true; track() }
        Task { await reconcile() }
    }

    private func track() {
        guard let model else { return }
        withObservationTracking {
            _ = model.fleet.peers; _ = model.fleet.freshness
            _ = model.decisions.items; _ = model.decisions.freshness
            _ = model.settings.privatePreviews; _ = model.settings.isPaired
        } onChange: { [weak self] in
            Task { @MainActor in
                guard let self else { return }
                self.track()
                await self.reconcile()
            }
        }
    }

    func reconcile() async {
        revision += 1
        guard !reconciling else { return }
        reconciling = true
        defer { reconciling = false }
        var applied = -1
        while applied != revision {
            applied = revision
            await apply()
        }
    }

    private func apply() async {
        guard let model, model.settings.isPaired, !model.isUnpairing,
              let api = model.decisions.api, let hubID = model.settings.publicKeyHex else { return }
        let all = Activity<FleetActivityAttributes>.activities
        for id in registration.tokens.keys where !all.contains(where: { $0.id == id }) {
            await registration.unregister(id: id, api: api)
        }
        let matches = all.filter { $0.attributes.hubID == hubID && $0.activityState != .ended && $0.activityState != .dismissed }
        let activity = matches.first
        for extra in all where extra.id != activity?.id {
            await registration.unregister(id: extra.id, api: api)
            await extra.end(nil, dismissalPolicy: .immediate)
        }
        let local = FleetActivityState.derive(peers: model.fleet.peers, decisions: model.decisions.items,
                                             fleet: model.fleet.freshness, queue: model.decisions.freshness,
                                             privatePreviews: model.settings.privatePreviews)
        let changed = lastLocal.map { !local.hasSamePresentation(as: $0) } ?? true
        lastLocal = local
        if local.state == "ended" {
            suppressedUntilIdle = false
            if let activity {
                await registration.unregister(id: activity.id, api: api)
                await activity.end(ActivityContent(state: local, staleDate: nil), dismissalPolicy: .default)
                stopWatching(activity.id)
            }
            return
        }
        if let activity {
            watch(activity, api: api)
            if changed && (local.state == "unavailable" || model.settings.privatePreviews) {
                let state = local.state == "unavailable" ? local : activity.content.state.redacted()
                if activity.content.state != state {
                    await activity.update(ActivityContent(state: state, staleDate: local.state == "unavailable" ? Date() : nil))
                }
            }
            return
        }
        guard !suppressedUntilIdle, local.state != "unavailable", ActivityAuthorizationInfo().areActivitiesEnabled else { return }
        do {
            let started = try Activity.request(attributes: FleetActivityAttributes(hubID: hubID),
                                               content: ActivityContent(state: local, staleDate: nil), pushType: .token)
            watch(started, api: api)
        } catch { model.settings.systemSurfaceError = "Live Activity unavailable: " + error.localizedDescription }
    }

    private func watch(_ activity: Activity<FleetActivityAttributes>, api: HubServing) {
        guard tokenTasks[activity.id] == nil else { return }
        tokenTasks[activity.id] = Task { [weak self] in
            if let token = activity.pushToken { await self?.register(activity.id, data: token, api: api) }
            for await token in activity.pushTokenUpdates {
                guard !Task.isCancelled else { return }
                await self?.register(activity.id, data: token, api: api)
            }
        }
        stateTasks[activity.id] = Task { [weak self] in
            for await state in activity.activityStateUpdates {
                guard !Task.isCancelled else { return }
                if state == .dismissed || state == .ended {
                    if state == .dismissed { self?.suppressedUntilIdle = true }
                    await self?.registration.unregister(id: activity.id, api: api)
                    self?.stopWatching(activity.id)
                    return
                }
            }
        }
    }

    private func register(_ id: String, data: Data, api: HubServing) async {
        await registration.register(id: id, token: data.map { String(format: "%02x", $0) }.joined(), api: api)
    }

    private func stopWatching(_ id: String) {
        tokenTasks.removeValue(forKey: id)?.cancel()
        stateTasks.removeValue(forKey: id)?.cancel()
    }

    func forget() async {
        let activities = Activity<FleetActivityAttributes>.activities
        for activity in activities { stopWatching(activity.id) }
        if let api = model?.decisions.api {
            for id in registration.tokens.keys { await registration.unregister(id: id, api: api) }
        }
        for activity in activities { await activity.end(nil, dismissalPolicy: .immediate) }
        registration.clearLocal()
        lastLocal = nil; suppressedUntilIdle = false
    }
}
