import SwiftUI
import TrantorCore
import TrantorDesign
import TrantorStore

struct CrewSeatTile: View {
    let seat: CrewSeatDisplay

    var body: some View {
        VStack(spacing: Space.sm) {
            SeatAstronaut(seat: seat.vendor, state: seat.state, size: .s64, decorative: true)
            Text(seat.name).font(.tHeadline).foregroundStyle(Palette.text)
                .fixedSize(horizontal: false, vertical: true)
            Text(seat.state.word).font(.tCallout).foregroundStyle(seat.state.textColor)
                .lineLimit(1)
        }
        .padding(Space.md)
        .frame(maxWidth: .infinity, minHeight: 156)
        .background(Palette.raised, in: RoundedRectangle(cornerRadius: Radius.lg))
        .contentShape(Rectangle())
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(seat.name), \(seat.state.word)")
    }
}

struct CrewSeatSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let peer: Peer
    let store: CrewStore
    @State private var messaging = false
    @State private var selectedCard: Card?

    private var current: Peer { store.fleet.peers.first { $0.id == peer.id } ?? peer }

    private var currentCard: Card? {
        guard model.board.project == store.project else { return nil }
        return model.board.cards.filter { $0.assignee == peer.session && ["doing", "blocked", "testing"].contains($0.status) }
            .sorted { $0.updated > $1.updated }.first
    }

    var body: some View {
        let seat = ProjectCrewDisplay.seat(current, cards: model.board.cards)
        ScrollView {
            VStack(alignment: .leading, spacing: Space.lg) {
                let request = model.request(for: current)
                HStack(spacing: Space.md) {
                    SeatAstronaut(seat: seat.vendor, state: request == nil ? seat.state : .waiting, size: .s44, decorative: true)
                    VStack(alignment: .leading) {
                        Text(seat.name).font(.title2.bold()).fixedSize(horizontal: false, vertical: true)
                        Text(request == nil ? seat.state.word : "Waits on you")
                            .font(.subheadline).foregroundStyle(request == nil ? seat.state.textColor : Palette.warnText)
                    }
                }
                Text([current.machine, current.model].filter { !$0.isEmpty }.joined(separator: " · "))
                    .font(.subheadline).foregroundStyle(Palette.muted)
                if let request {
                    let summary = NowDecisionSummary(item: request)
                    VStack(alignment: .leading, spacing: Space.sm) {
                        if request.ts > 0 { TimeAgo(millis: request.ts) }
                        Text(summary.title).font(.headline)
                        if case .ask = request.kind {
                            Button("Answer in chat") {
                                dismiss()
                                model.open(.project(store.project, section: "chat"))
                                model.chat(project: store.project).focusedToolID = request.id
                            }.buttonStyle(AuroraButtonStyle(.primary))
                        } else {
                            Button("Review in Now") {
                                dismiss()
                                model.openProjectSection = nil
                                model.open(.decision(request.id))
                            }.buttonStyle(AuroraButtonStyle(.primary))
                        }
                    }
                    .padding(Space.md)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Palette.raised, in: RoundedRectangle(cornerRadius: Radius.lg))
                    .overlay(RoundedRectangle(cornerRadius: Radius.lg).strokeBorder(Palette.warn))
                }
                VStack(alignment: .leading, spacing: Space.sm) {
                    Hairline()
                    Text("Current card").font(.tCaption).foregroundStyle(Palette.text2)
                    if let card = currentCard {
                        Button { selectedCard = card } label: {
                            Text(verbatim: "#\(card.id) · \(card.title)").font(.tBody).fixedSize(horizontal: false, vertical: true)
                                .frame(maxWidth: .infinity, minHeight: HitTarget.minimum, alignment: .leading)
                        }.accessibilityIdentifier("crew.seat.card")
                    } else { Text("No active card").font(.tBody) }
                }
                fact("Last seen", current.lastSeen > 0
                    ? Date(timeIntervalSince1970: current.lastSeen / 1000).formatted(date: .abbreviated, time: .shortened)
                    : "Not reported")
                if !current.status.isEmpty && current.status.lowercased() != seat.state.word.lowercased() { fact("Reported status", current.status) }
                if let reason = store.disabledReason {
                    Text(reason).font(.tCallout).foregroundStyle(Palette.text2)
                }
                if let error = store.error {
                    Text(error).font(.tCallout).foregroundStyle(Palette.down)
                }
                Button { messaging = true } label: { Text("Message").frame(maxWidth: .infinity) }
                    .buttonStyle(AuroraButtonStyle(.primary))
                    .accessibilityIdentifier("crew.seat.message")
            }
            .padding(Space.lg)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .background(Palette.bg)
        .navigationTitle("Seat")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if CrewPresentation.canControl(current) {
                ToolbarItem(placement: .topBarTrailing) { SeatMenu(peer: current, store: store) }
            }
            ToolbarItem(placement: .confirmationAction) {
                Button("Done") { dismiss() }.accessibilityIdentifier("crew.seat.close")
            }
        }
        .sheet(item: $selectedCard) { card in
            NavigationStack { CardDetailView(card: card) }.trantorTheme()
        }
        .sheet(isPresented: $messaging) {
            NavigationStack { CrewSeatMessage(peer: current) }.trantorTheme()
        }
    }

    private func fact(_ label: String, _ value: String) -> some View {
        VStack(alignment: .leading, spacing: Space.sm) {
            Hairline()
            Text(label).font(.tCaption).foregroundStyle(Palette.text2)
            Text(value).font(.tBody).fixedSize(horizontal: false, vertical: true)
        }
        .accessibilityElement(children: .combine)
    }
}

struct CrewSeatMessage: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let peer: Peer

    var body: some View {
        VStack(alignment: .leading, spacing: Space.md) {
            Text("To \(peer.session)").font(.tHeadline).lineLimit(1).padding(Space.md)
            Spacer()
            ActivityMessageComposer(draftKey: "fleet.draft.\(peer.session)", recipient: peer.session) { text in
                await model.inbox.send(to: peer.session, text: text, project: peer.project)
            }
        }
        .background(Palette.bg)
        .navigationTitle("Message")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
    }
}
