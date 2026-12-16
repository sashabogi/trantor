import SwiftUI
import TrantorDesign

/// Foundation parses block structure and inline emphasis, links and code together.
struct ChatMarkdownBlock: Identifiable {
    enum Kind { case paragraph, heading(Int), code, table }
    let id: Int
    var kind: Kind = .paragraph
    var text = AttributedString()
    var marker: String?
    var quoted = false
    var rows: [[AttributedString]] = []

    static func parse(_ source: String) -> [Self] {
        guard let document = try? AttributedString(markdown: source, options: .init(interpretedSyntax: .full)) else {
            return [Self(id: 0, text: AttributedString(source))]
        }
        var blocks: [Self] = []
        for run in document.runs {
            let intents = run.presentationIntent?.components ?? []
            var text = AttributedString(document[run.range])
            text.presentationIntent = nil
            if let table = intents.first(where: { if case .table = $0.kind { return true }; return false }) {
                if blocks.last?.id != table.identity { blocks.append(Self(id: table.identity, kind: .table)) }
                var row = 0, column = 0
                for intent in intents {
                    if case .tableRow(let index) = intent.kind { row = index }
                    if case .tableCell(let index) = intent.kind { column = index }
                }
                let index = blocks.count - 1
                while blocks[index].rows.count <= row { blocks[index].rows.append([]) }
                while blocks[index].rows[row].count <= column { blocks[index].rows[row].append(AttributedString()) }
                blocks[index].rows[row][column].append(text)
            } else {
                let id = intents.first?.identity ?? 0
                if blocks.last?.id != id {
                    var block = Self(id: id)
                    for intent in intents {
                        switch intent.kind {
                        case .header(let level): block.kind = .heading(level)
                        case .codeBlock: block.kind = .code
                        case .blockQuote: block.quoted = true
                        case .listItem(let ordinal):
                            let ordered = intents.contains { if case .orderedList = $0.kind { return true }; return false }
                            block.marker = ordered ? "\(ordinal)." : "•"
                        default: break
                        }
                    }
                    blocks.append(block)
                }
                blocks[blocks.count - 1].text.append(text)
            }
        }
        return blocks
    }
}

struct ChatMarkdown: View {
    let source: String
    @Environment(\.dynamicTypeSize) private var typeSize
    @ScaledMetric(relativeTo: .body) private var minimumColumnWidth = 140.0
    @State private var width: CGFloat = 0

    var body: some View {
        VStack(alignment: .leading, spacing: Space.md) {
            ForEach(ChatMarkdownBlock.parse(source)) { block in
                if case .table = block.kind {
                    table(block.rows)
                } else {
                    HStack(alignment: .top, spacing: Space.sm) {
                        if block.quoted { Rectangle().fill(Palette.accentText).frame(width: 2) }
                        if let marker = block.marker { Text(marker).font(.body).accessibilityHidden(true) }
                        blockText(block)
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .foregroundStyle(Palette.text)
        .textSelection(.enabled)
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
    }

    @ViewBuilder private func blockText(_ block: ChatMarkdownBlock) -> some View {
        switch block.kind {
        case .code:
            Text(block.text).font(.tData)
                .fixedSize(horizontal: false, vertical: true)
                .padding(Space.sm)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Palette.raised, in: RoundedRectangle(cornerRadius: Radius.sm))
        case .heading(let level):
            Text(block.text).font(level == 1 ? .tTitle : .tHeadline)
                .fixedSize(horizontal: false, vertical: true).accessibilityAddTraits(.isHeader)
        default:
            Text(block.text).font(.body).fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    @ViewBuilder private func table(_ rows: [[AttributedString]]) -> some View {
        let columns = rows.map(\.count).max() ?? 0
        if columns > 0 {
            if !typeSize.isAccessibilitySize && width >= minimumColumnWidth * Double(columns) {
                // A fixed cell width derived from the previous layout can keep the entire
                // transcript wider than the viewport after rotation or a safe-area change.
                VStack(spacing: Space.sm) {
                    ForEach(rows.indices, id: \.self) { row in
                        HStack(alignment: .top, spacing: Space.sm) {
                            ForEach(0..<columns, id: \.self) { column in
                                Text(column < rows[row].count ? rows[row][column] : AttributedString())
                                    .font(row == 0 ? .tCaption : .tBody)
                                    .foregroundStyle(row == 0 ? Palette.text2 : Palette.text)
                                    .fixedSize(horizontal: false, vertical: true)
                                    .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
                            }
                        }
                        if row < rows.count - 1 { Divider() }
                    }
                }
                .accessibilityIdentifier("chat.markdown.table")
            } else {
                VStack(alignment: .leading, spacing: Space.md) {
                    ForEach(Array(rows.dropFirst().enumerated()), id: \.offset) { _, row in
                        VStack(alignment: .leading, spacing: Space.sm) {
                            ForEach(row.indices, id: \.self) { column in
                                if column > 0, let header = rows.first, column < header.count {
                                    Text(header[column]).font(.tCaption).foregroundStyle(Palette.text2)
                                }
                                Text(row[column]).font(column == 0 ? .tHeadline : .tBody)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                        }
                        Divider()
                    }
                    if rows.count == 1, let header = rows.first {
                        ForEach(header.indices, id: \.self) { Text(header[$0]).font(.tCaption) }
                    }
                }
                .accessibilityIdentifier("chat.markdown.table.rows")
            }
        }
    }
}
