import SwiftUI
import TrantorCore
import TrantorDesign
import TrantorStore

/// Prompts and structured asks stay owned by their chat, even when answered in Now.
struct NowChatRequest: Identifiable {
    enum Content {
        case prompt(ChatPrompt)
        case question(ChatBlock)
    }
    let project: String
    let content: Content

    var id: String {
        switch content {
        case .prompt(let prompt): "prompt-\(project)-\(prompt.id)"
        case .question(let block): "question-\(project)-\(block.toolID)"
        }
    }
    var title: String {
        switch content {
        case .prompt(let prompt): ChatPromptCopy(prompt: prompt).title
        case .question(let block): block.ask.first?.question ?? block.text
        }
    }
    var kind: String {
        if case .prompt(let prompt) = content { return ChatPromptCopy(prompt: prompt).eyebrow }
        return "Question"
    }

    @MainActor @ViewBuilder func card(model: AppModel) -> some View {
        let store = model.chat(project: project)
        switch content {
        case .prompt(let prompt):
            ChatPromptCard(prompt: prompt, store: store, showsProject: true,
                           onOpenProject: { model.open(.project(project, section: "chat")) })
        case .question(let block):
            VStack(alignment: .leading, spacing: Space.xs) {
                Button { model.open(.project(project, section: "chat")); store.focusedToolID = block.toolID } label: {
                    HStack { ConversationMark(name: project); Text(project); Image(systemName: "chevron.right") }
                        .font(.subheadline).frame(minHeight: HitTarget.minimum)
                }
                ChatQuestionCard(block: block, store: store)
            }
        }
    }
}

extension AppModel {
    var terminalRequests: [NowChatRequest] {
        promptChats.compactMap { chat in
            chat.snapshot.prompt.map { NowChatRequest(project: chat.project, content: .prompt($0)) }
        }
    }

    var questionRequests: [NowChatRequest] {
        questionChats.flatMap { chat in
            chat.pendingQuestions.map { NowChatRequest(project: chat.project, content: .question($0)) }
        }
    }
}
