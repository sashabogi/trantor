import Foundation

extension Peer {
    public func assignedCard(in cards: [Card]) -> Card? {
        func matches(_ card: Card) -> Bool {
            card.project == project && card.assignee == session && ["doing", "blocked", "testing"].contains(card.status)
        }
        if let currentCard, matches(currentCard) { return currentCard }
        if currentCardReported { return nil }
        return cards.filter(matches).sorted { ($0.updated, $0.id) > ($1.updated, $1.id) }.first
    }
}
