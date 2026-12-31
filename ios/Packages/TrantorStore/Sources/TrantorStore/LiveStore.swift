import Foundation
import HubClient
import Observation
import TrantorCore

/// Live items, Done shelf and cross-project Tidy up state for iPhone and iPad.
@MainActor @Observable
public final class LiveStore {
    public static let sectionPreviewLimit = 5

    public struct SectionSlice<T: Sendable>: Sendable {
        public let shown: [T]
        public let total: Int
        public let more: Int
    }

    /// Computes header count and "N more" from the full active list BEFORE cutting to the preview limit.
    public static func sectionSlice<T: Sendable>(
        _ items: [T],
        expanded: Bool,
        searching: Bool,
        limit: Int = sectionPreviewLimit
    ) -> SectionSlice<T> {
        let total = items.count
        if expanded || searching || total <= limit {
            return SectionSlice(shown: items, total: total, more: 0)
        }
        return SectionSlice(shown: Array(items.prefix(limit)), total: total, more: total - limit)
    }

    public var api: HubServing?
    public private(set) var items: [LiveItem] = []
    public private(set) var doneItems: [LiveItem] = []
    /// Total Done items across readable projects (never overwritten by a Done search query).
    public private(set) var doneTotal = 0
    /// Total Done items matching the active Done shelf search query.
    public private(set) var doneFilteredTotal = 0
    /// True while any item in Done received a newer version since approval or manual put-away.
    public private(set) var doneHasNew = false
    public private(set) var tidyPreview: LiveTidyPreview?
    /// False on older hubs that do not have `/live/done` or `/live/tidy` yet.
    public private(set) var tidySupported = false
    public private(set) var lastUndo: LiveTidyApplyResult?
    public private(set) var isLoading = false
    public private(set) var error: String?

    public init(api: HubServing? = nil) {
        self.api = api
    }

    public var runningItems: [LiveItem] {
        items.filter { $0.isRunning && $0.putAway == nil }
    }

    public var waitingItems: [LiveItem] {
        items.filter { !$0.isRunning && $0.isWaiting }
    }

    public var newItems: [LiveItem] {
        items.filter { !$0.isRunning && !$0.isWaiting && $0.putAway == nil }
    }

    public func refresh(project: String? = nil) async {
        guard let api else { return }
        isLoading = true
        error = nil
        defer { isLoading = false }
        do {
            let fetched: [LiveItem]
            if let project, !project.isEmpty {
                fetched = (try await api.liveList(project: project)) ?? []
            } else {
                fetched = (try await api.liveAll()) ?? []
            }
            items = fetched
            let done = try await api.liveDone(query: "")
            let tidy = try await api.liveTidyPreview()
            if let done {
                tidySupported = true
                doneItems = done.items
                doneTotal = done.total
                doneFilteredTotal = done.total
                doneHasNew = done.hasNew ?? done.items.contains { ($0.newSinceApproval > 0 || $0.newSincePutAway > 0) && !$0.seen }
            } else {
                tidySupported = false
                doneItems = []
                doneTotal = 0
                doneFilteredTotal = 0
                doneHasNew = false
            }
            tidyPreview = tidy
        } catch {
            self.error = (error as? HubError)?.userMessage ?? error.localizedDescription
        }
    }

    public func searchDone(query: String) async {
        guard let api else { return }
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        do {
            if let done = try await api.liveDone(query: trimmed) {
                doneItems = done.items
                doneFilteredTotal = done.total
                if trimmed.isEmpty {
                    doneTotal = done.total
                    doneHasNew = done.hasNew ?? done.items.contains { ($0.newSinceApproval > 0 || $0.newSincePutAway > 0) && !$0.seen }
                }
            }
        } catch {
            self.error = (error as? HubError)?.userMessage ?? error.localizedDescription
        }
    }

    public func detail(project: String, id: String) async -> LiveItem? {
        guard let api else { return nil }
        return try? await api.liveItem(project: project, id: id)
    }

    public func markSeen(_ item: LiveItem) async {
        guard let api, !item.isRunning, !item.seen else { return }
        try? await api.liveSeen(project: item.project, id: item.id, rev: item.rev)
        if let done = try? await api.liveDone(query: "") {
            doneItems = done.items
            doneTotal = done.total
            doneHasNew = done.hasNew ?? done.items.contains { ($0.newSinceApproval > 0 || $0.newSincePutAway > 0) && !$0.seen }
        }
    }

    /// Quietly moves an item to Done without sending any chat message.
    @discardableResult
    public func putAway(_ item: LiveItem) async -> LiveItem? {
        guard let api else { return nil }
        error = nil
        do {
            guard let updated = try await api.livePutAway(project: item.project, id: item.id, reason: .putAway) else {
                return nil
            }
            items.removeAll { $0.project == item.project && $0.id == item.id }
            doneItems.removeAll { $0.project == item.project && $0.id == item.id }
            doneItems.insert(updated, at: 0)
            doneTotal = max(doneTotal + 1, doneItems.count)
            doneFilteredTotal = max(doneFilteredTotal + 1, doneItems.count)
            tidyPreview = try? await api.liveTidyPreview()
            return updated
        } catch {
            self.error = (error as? HubError)?.userMessage ?? error.localizedDescription
            return nil
        }
    }

    /// Restores an item from Done back to Live.
    @discardableResult
    public func bringBack(_ item: LiveItem) async -> LiveItem? {
        guard let api else { return nil }
        error = nil
        do {
            guard let updated = try await api.liveBringBack(project: item.project, id: item.id) else {
                return nil
            }
            doneItems.removeAll { $0.project == item.project && $0.id == item.id }
            doneTotal = max(0, doneTotal - 1)
            doneFilteredTotal = max(0, doneFilteredTotal - 1)
            if doneItems.count == doneTotal {
                doneHasNew = doneItems.contains { ($0.newSinceApproval > 0 || $0.newSincePutAway > 0) && !$0.seen }
            }
            items.removeAll { $0.project == item.project && $0.id == item.id }
            items.insert(updated, at: 0)
            tidyPreview = try? await api.liveTidyPreview()
            return updated
        } catch {
            self.error = (error as? HubError)?.userMessage ?? error.localizedDescription
            return nil
        }
    }

    /// Marks approved and notifies the project chat.
    @discardableResult
    public func approve(_ item: LiveItem) async -> LiveItem? {
        guard let api else { return nil }
        error = nil
        do {
            let updated = try await api.liveMark(project: item.project, id: item.id, mark: "approved")
            _ = try? await api.sendLiveApprovalNote(project: item.project, text: "Looks good: \(item.title)")
            if let updated {
                if updated.putAway != nil {
                    items.removeAll { $0.project == item.project && $0.id == item.id }
                    doneItems.removeAll { $0.project == item.project && $0.id == item.id }
                    doneItems.insert(updated, at: 0)
                    doneTotal = max(doneTotal + 1, doneItems.count)
                    doneFilteredTotal = max(doneFilteredTotal + 1, doneItems.count)
                } else if let idx = items.firstIndex(where: { $0.project == item.project && $0.id == item.id }) {
                    items[idx] = updated
                }
            }
            tidyPreview = try? await api.liveTidyPreview()
            return updated
        } catch {
            self.error = (error as? HubError)?.userMessage ?? error.localizedDescription
            return nil
        }
    }

    @discardableResult
    public func applyTidy(keep: [(project: String, id: String)] = []) async -> LiveTidyApplyResult? {
        guard let api else { return nil }
        error = nil
        do {
            guard let result = try await api.liveTidyApply(keep: keep) else { return nil }
            lastUndo = result.count > 0 ? result : nil
            await refresh()
            return result
        } catch {
            self.error = (error as? HubError)?.userMessage ?? error.localizedDescription
            return nil
        }
    }

    public func undoTidy() async {
        guard let api, let batch = lastUndo else { return }
        error = nil
        do {
            _ = try await api.liveTidyUndo(batchId: batch.batchId)
            lastUndo = nil
            await refresh()
        } catch {
            self.error = (error as? HubError)?.userMessage ?? error.localizedDescription
        }
    }
}
