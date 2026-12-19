import SwiftUI
import TrantorCore
import TrantorDesign
import TrantorStore

struct ConversationSummary: Identifiable {
    let project: Project
    let excerpt: String
    let waiting: Int
    let working: Bool
    let workingSeat: String?
    let unread: Int
    let updated: Double

    var id: String { project.project }
    var failed: Bool { project.counts["failed", default: 0] > 0 }
    private var priority: Int { failed ? 0 : waiting > 0 ? 1 : 2 }

    @MainActor init(_ project: Project, model: AppModel) {
        self.project = project
        let chat = model.chat(project: project.project)
        let decisions = model.decisions.items.filter { $0.project == project.project }
        let prompt = chat.hasLiveSnapshot ? chat.snapshot.prompt : nil
        let questions = chat.pendingQuestions
        working = project.counts["doing", default: 0] > 0 || project.counts["testing", default: 0] > 0
        workingSeat = model.fleet.peers.first {
            $0.project == project.project && $0.online && $0.status.hasPrefix("working")
        }.map { CrewStore.spec(for: $0) }
        waiting = decisions.count + questions.count + (prompt == nil ? 0 : 1)
        updated = max(project.lastActivity, chat.snapshot.updatedAt)
        unread = model.inbox.received.filter {
            $0.project == project.project && $0.id > model.inbox.readUpTo && $0.to == model.inbox.identity
        }.count
        if let prompt {
            excerpt = ProjectListLayout.plainText(prompt.title.isEmpty ? prompt.text : prompt.title)
        } else if let decision = decisions.first {
            excerpt = ProjectListLayout.plainText(NowDecisionSummary(item: decision).title)
        } else if let question = questions.first?.ask.first {
            excerpt = ProjectListLayout.plainText(question.question)
        } else {
            excerpt = ProjectListLayout.excerpt(chat.turns)
        }
    }

    static func precedes(_ lhs: Self, _ rhs: Self) -> Bool {
        if lhs.priority != rhs.priority { return lhs.priority < rhs.priority }
        if lhs.updated != rhs.updated { return lhs.updated > rhs.updated }
        return lhs.id.localizedStandardCompare(rhs.id) == .orderedAscending
    }
}

struct ConversationMark: View {
    let name: String
    @ScaledMetric(relativeTo: .headline) private var height = 24
    var body: some View {
        RoundedRectangle(cornerRadius: Radius.xs)
            .fill(ProjectHue.color(for: name)).frame(width: height / 3, height: height)
            .accessibilityHidden(true)
    }
}

struct ProjectHeading: View {
    let project: String
    var body: some View {
        HStack(spacing: Space.sm) {
            ConversationMark(name: project)
            Text(project).font(.title2.bold()).foregroundStyle(Palette.text)
                .fixedSize(horizontal: false, vertical: true)
        }.accessibilityAddTraits(.isHeader)
    }
}
