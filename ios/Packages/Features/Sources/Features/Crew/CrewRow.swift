import SwiftUI
import TrantorCore
import TrantorDesign
import TrantorStore

extension AppModel {
    func request(for peer: Peer) -> DecisionItem? {
        decisions.items.first { $0.project == peer.project && NowDecisionSummary(item: $0).requester == peer.session }
    }
}

struct CrewRow: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dynamicTypeSize) private var typeSize
    let peer: Peer
    let store: CrewStore
    let open: () -> Void

    var body: some View {
        let cards = model.board.project == store.project ? model.board.cards : []
        let seat = ProjectCrewDisplay.seat(peer, cards: cards)
        let request = model.request(for: peer)
        let subtitle = request.map { NowDecisionSummary(item: $0).title } ?? seat.cardLine ?? peer.status
        HStack(spacing: Space.sm) {
            Button(action: open) {
                HStack(spacing: Space.sm) {
                    SeatAstronaut(seat: seat.vendor, state: request == nil ? seat.state : .waiting,
                                   size: typeSize.isAccessibilitySize ? .s44 : .s32, decorative: true)
                    VStack(alignment: .leading, spacing: Space.xs) {
                        let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading)) : AnyLayout(HStackLayout())
                        layout {
                            Text(seat.name).font(.headline)
                            if request != nil {
                                Label("Waits on you", systemImage: "exclamationmark.triangle").foregroundStyle(Palette.warnText)
                            } else if AuroraStandingState.hasFailed(peer) {
                                Label("Failed", systemImage: "xmark").foregroundStyle(Palette.badText)
                            } else {
                                Text(peer.status == "idle" ? "Idle" : seat.state.word).foregroundStyle(seat.state.textColor)
                            }
                        }.font(.subheadline)
                        Text([peer.machine, subtitle].filter { !$0.isEmpty }.joined(separator: " · "))
                            .font(.footnote).foregroundStyle(Palette.muted)
                            .lineLimit(typeSize.isAccessibilitySize ? nil : 2)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .frame(minHeight: HitTarget.minimum).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("crew.row.\(seat.name)")
            if CrewPresentation.canControl(peer) { SeatMenu(peer: peer, store: store) }
        }
        .padding(.vertical, Space.sm).padding(.horizontal, Space.md)
        .background(Palette.raised, in: RoundedRectangle(cornerRadius: Radius.lg))
    }
}

struct SeatMenu: View {
    let peer: Peer
    let store: CrewStore
    @State private var swapping = false
    @State private var stopping = false

    private var name: String { CrewStore.spec(for: peer) }
    private var targetMatches: Bool { peer.machine.isEmpty || peer.machine == store.selectedMachine }

    var body: some View {
        Menu {
            Button("Swap seat") { swapping = true }.accessibilityIdentifier("crew.swap.\(name)")
            Button("Stop seat…", role: .destructive) { stopping = true }
                .accessibilityIdentifier("crew.stop.\(name)")
        } label: {
            Image(systemName: "ellipsis").frame(minWidth: HitTarget.minimum, minHeight: HitTarget.minimum)
        }
        .accessibilityLabel("More for \(name)")
        .disabled(store.busy || store.disabledReason != nil || !targetMatches || !CrewPresentation.canControl(peer))
        .accessibilityHint(targetMatches ? "" : "Select \(peer.machine) in Crew to control this seat.")
        .sheet(isPresented: $swapping) { CrewRosterSheet(store: store, replacing: name) }
        .alert("Stop seat?", isPresented: $stopping) {
            Button("Cancel", role: .cancel) {}
            Button("Stop seat", role: .destructive) {
                guard targetMatches else { return }
                Task { await store.command(.down, seats: [name]) }
            }
        } message: { Text("Stop \(name) in \(store.project) on \(store.selectedMachine).") }
    }
}
