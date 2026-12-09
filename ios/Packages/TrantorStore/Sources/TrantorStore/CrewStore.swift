import Foundation
import HubClient
import Observation
import TrantorCore

@MainActor @Observable
public final class CrewStore {
    public let project: String
    public let fleet: FleetStore
    public private(set) var host = ""
    /// #13918: every machine that published a crew roster; the phone sends commands to the picked one.
    public private(set) var machines: [CrewRosterMachine] = []
    public private(set) var selectedMachine = ""
    public private(set) var roster: [RosterSeat] = []
    public private(set) var commands: [CrewCommandStatus] = []
    public private(set) var sending = false
    public private(set) var freshness = Freshness()
    public var error: String?
    public var api: HubServing?
    @ObservationIgnored public var mayControl: () -> Bool = { false }
    @ObservationIgnored public var requiresAuthentication: () -> Bool = { true }
    /// Rosters are republished every 10 minutes; one that has not been refreshed in 25 means the
    /// machine stopped answering (a Mac with its lid closed, a relay that died).
    @ObservationIgnored public var rosterStaleAfter: TimeInterval = 25 * 60
    @ObservationIgnored public var now: () -> Date = Date.init
    private let authenticator: any Authenticator
    private var userPicked = false
    private var generation = 0
    private var checking = false
    @ObservationIgnored private var polling: Task<Void, Never>?

    public init(project: String, fleet: FleetStore, api: HubServing? = nil,
                authenticator: any Authenticator = DeviceAuthenticator()) {
        self.project = project; self.fleet = fleet; self.api = api; self.authenticator = authenticator
    }

    public var seats: [Peer] {
        fleet.peers.filter { $0.project == project && $0.kind == "agent" && Self.validSpec(Self.spec(for: $0)) }
    }
    public var busy: Bool { sending || commands.contains { !$0.isFinal } }
    public var disabledReason: String? {
        guard api != nil else { return "Pair with your hub to control the crew." }
        guard mayControl() else { return "Crew controls need approver or owner access to this project." }
        guard machines.contains(where: isFresh) else { return "No machine is answering crew commands. Open Trantor on your Mac or turn on the crew relay on another machine." }
        guard let picked = machines.first(where: { $0.machine == selectedMachine }) else { return "Choose a machine to run the crew on." }
        if let reason = unavailableReason(picked) { return reason }
        return nil
    }

    public func isFresh(_ machine: CrewRosterMachine) -> Bool { staleReason(machine) == nil }

    /// #14923: why the picker can't send to this machine — stale, or unlabelled while another machine
    /// also answers (an untargeted command could be claimed by any relay, including a down).
    public func unavailableReason(_ machine: CrewRosterMachine) -> String? {
        staleReason(machine) ?? unlabelledReason(machine)
    }

    /// An unlabelled machine's commands go out untargeted; that is only safe while it is the one
    /// machine answering.
    public func unlabelledReason(_ machine: CrewRosterMachine) -> String? {
        guard Self.target(machine.machine) == nil, machines.filter(isFresh).count > 1 else { return nil }
        return "\(machine.machine) has no machine label, so another machine could take its commands. Give it a label to run the crew there."
    }

    /// Why a machine can't take commands right now, or nil when its roster is recent.
    public func staleReason(_ machine: CrewRosterMachine) -> String? {
        guard machine.updatedAt > 0 else { return "\(machine.machine) has not reported its roster." }
        let age = now().timeIntervalSince1970 - machine.updatedAt / 1000
        guard age > rosterStaleAfter else { return nil }
        return "\(machine.machine) last answered \(Int(age / 60)) min ago."
    }

    public func select(machine: String) {
        guard let picked = machines.first(where: { $0.machine == machine }) else { return }
        selectedMachine = picked.machine
        userPicked = true
        error = nil
        applyRoster()
    }

    public static func allowsControl(scopes: [Scope], project: String) -> Bool {
        scopes.contains { ($0.project == "*" || $0.project == project) && ["approver", "owner"].contains($0.role) }
    }

    public static func spec(for peer: Peer) -> String { String(peer.session.split(separator: ":").first ?? "") }

    public static func validSpec(_ spec: String) -> Bool {
        guard let range = spec.range(of: "^[a-z][a-z0-9-]{0,30}(:[A-Za-z0-9._/-]{1,80})?$", options: .regularExpression),
              range == spec.startIndex..<spec.endIndex else { return false }
        return spec.split(separator: ":").first != "claude"
    }

    public func refresh() async {
        guard !freshness.isLoading else { return }
        guard let api else { freshness.failed(HubError.offline(op: nil)); return }
        freshness.begin(step: "Waiting for crew roster")
        let current = generation
        do {
            async let incomingRoster = api.crewRoster()
            async let incomingChat = api.chat(project: project, after: -1)
            let (incoming, snapshot) = try await (incomingRoster, incomingChat)
            guard current == generation else { return }
            host = snapshot.host
            machines = incoming.filter { !$0.machine.isEmpty }.sorted { $0.machine < $1.machine }
            if !userPicked || !machines.contains(where: { $0.machine == selectedMachine }) {
                userPicked = false
                selectedMachine = Self.defaultMachine(machines, host: host) { self.unavailableReason($0) == nil }
            }
            applyRoster()
            freshness.fresh()
        } catch { if current == generation { freshness.failed(error) } }
        if current == generation { await fleet.refresh() }
    }

    /// The chat host when it can take commands, else the first machine that can, else the host's row.
    static func defaultMachine(_ machines: [CrewRosterMachine], host: String, usable: (CrewRosterMachine) -> Bool) -> String {
        if let row = machines.first(where: { $0.machine == host }), usable(row) { return row.machine }
        if let row = machines.first(where: usable) { return row.machine }
        return machines.first { $0.machine == host }?.machine ?? ""
    }

    private func applyRoster() {
        roster = (machines.first { $0.machine == selectedMachine }?.seats ?? []).filter { Self.validSpec($0.agent) }
            .map { seat in
                var seat = seat
                if seat.spec.isEmpty || !Self.validSpec(seat.spec) {
                    seat.available = false
                    seat.reason = "Can't launch this seat from the phone"
                }
                return seat
            }
            .reduce(into: [String: RosterSeat]()) { $0[$1.agent] = $1 }.values.sorted { $0.agent < $1.agent }
    }

    /// The hub only accepts a label-shaped target; an unlabelled Mac's roster is keyed on its signer
    /// name, so its commands go out untargeted, as before #13918.
    static func target(_ machine: String) -> String? {
        guard let range = machine.range(of: "^[a-z0-9-]{1,24}$", options: .regularExpression),
              range == machine.startIndex..<machine.endIndex else { return nil }
        return machine
    }

    public func needsCostConfirmation(seats: [String]) -> Bool {
        seats.contains { spec in roster.first { $0.launchSpec == spec }?.metered ?? true }
    }

    private func validate(action: CrewAction, seats: [String], from: String?, to: String?, costConfirmed: Bool) -> String? {
        guard seats.count <= 6, Set(seats).count == seats.count, seats.allSatisfy(Self.validSpec) else {
            return "Choose up to six valid seats."
        }
        let targets: [String]
        switch action {
        case .up:
            guard !seats.isEmpty, from == nil, to == nil else { return "Choose at least one seat to add." }
            targets = seats
        case .down:
            guard from == nil, to == nil else { return "Choose the seats to stop." }
            targets = []
        case .swap:
            guard seats.isEmpty, let from, let to, Self.validSpec(from), Self.validSpec(to), from != to else {
                return "Choose a different valid replacement seat."
            }
            targets = [to]
        }
        for spec in targets {
            guard let seat = roster.first(where: { $0.launchSpec == spec }) else { return "Refresh the roster before choosing a seat." }
            guard seat.available else { return seat.reason.isEmpty ? "\(seat.agent) is unavailable on \(selectedMachine)." : seat.reason }
        }
        if needsCostConfirmation(seats: targets), !costConfirmed { return "This seat costs money per token" }
        return nil
    }

    @discardableResult
    public func command(_ action: CrewAction, seats: [String] = [], from: String? = nil, to: String? = nil,
                        costConfirmed: Bool = false) async -> Bool {
        guard !busy else { return false }
        error = disabledReason ?? validate(action: action, seats: seats, from: from, to: to, costConfirmed: costConfirmed)
        guard error == nil, let api else { return false }
        sending = true
        let current = generation
        defer { sending = false }
        let authenticated = requiresAuthentication() ? await authenticator.authenticate() : true
        guard current == generation else { return false }
        guard authenticated, !Task.isCancelled else { error = "Not confirmed"; return false }
        error = disabledReason ?? validate(action: action, seats: seats, from: from, to: to, costConfirmed: costConfirmed)
        guard error == nil else { return false }
        do {
            let receipt = try await api.crewCommand(project: project, action: action, seats: seats, from: from, to: to,
                                                  machine: Self.target(selectedMachine))
            guard current == generation else { return false }
            try accept(receipt)
            if receipt.isFinal { await fleet.refresh() } else { startPolling() }
            return true
        } catch let failure as HubError where failure.isConnectivity {
            let op: String?
            switch failure { case .offline(let id), .timeout(let id): op = id; default: op = nil }
            let result = if let op { try? await api.reconcile(op: op) } else { nil as OpOutcome? }
            guard current == generation else { return false }
            if let result, result.isCommitted,
               let data = try? JSONEncoder().encode(result.body),
               let receipt = try? JSONDecoder().decode(CrewCommandStatus.self, from: data),
               (try? accept(receipt)) != nil {
                if receipt.isFinal { await fleet.refresh() } else { startPolling() }
                return true
            }
            error = result?.isRejected == true ? result?.body["error"]?.stringValue :
                "Delivery is unconfirmed. Check the crew on your Mac before trying again."
        } catch { if current == generation { self.error = DecisionsStore.describe(error) } }
        return false
    }

    private func accept(_ receipt: CrewCommandStatus) throws {
        guard !receipt.id.isEmpty, ["queued", "claimed", "done", "failed", "expired"].contains(receipt.status) else {
            throw HubError.decoding("Missing or unknown crew command receipt")
        }
        commands.insert(receipt, at: 0)
        commands = Array(commands.prefix(20))
    }

    private func startPolling() {
        guard polling == nil else { return }
        polling = Task { [weak self] in
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(2)) } catch { break }
                guard let self else { break }
                await self.refreshCommands()
                if !self.commands.contains(where: { !$0.isFinal }) { break }
            }
            self?.polling = nil
        }
    }

    public func refreshCommands() async {
        guard let api, !checking else { return }
        checking = true
        defer { checking = false }
        let current = generation
        for command in commands where !command.isFinal {
            do {
                var receipt = try await api.crewCommandStatus(id: command.id)
                guard current == generation, !Task.isCancelled else { return }
                guard receipt.id == command.id else { throw HubError.decoding("Crew command receipt did not match") }
                if !["queued", "claimed", "done", "failed", "expired"].contains(receipt.status) {
                    receipt = CrewCommandStatus(id: command.id, status: "failed", error: "The hub returned an unknown crew command status.")
                }
                if let index = commands.firstIndex(where: { $0.id == receipt.id }) { commands[index] = receipt }
                error = nil
                if receipt.isFinal { await fleet.refresh() }
            } catch HubError.notFound {
                guard current == generation else { return }
                if let index = commands.firstIndex(where: { $0.id == command.id }) {
                    commands[index] = CrewCommandStatus(id: command.id, status: "failed", error: "This command receipt is no longer available. Check the crew on your Mac.")
                }
                await fleet.refresh()
            } catch { if current == generation { self.error = DecisionsStore.describe(error) } }
        }
    }

    public func disconnect() {
        generation += 1
        freshness = Freshness()
        polling?.cancel(); polling = nil
        api = nil; host = ""; machines = []; selectedMachine = ""; userPicked = false; roster = []; commands = []; error = nil
    }
}
