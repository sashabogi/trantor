import SwiftUI
import TrantorCore
import TrantorDesign
import TrantorStore

/// Fleet > Usage: every provider's quota, reset and state with where the number came from and how
/// old it is, then the last day's turns and tokens by seat.
struct UsageContent: View {
    @Environment(AppModel.self) private var model

    /// What is said when the hub offered this phone the balances read only.
    static let reducedNote = "This hub address gives the phone balances only. Not shown here: the machine each number came from, how old it is, and the last 24 hours by seat."

    var body: some View {
        let usage = model.usage
        VStack(alignment: .leading, spacing: Space.md) {
            StandardReadState(freshness: usage.freshness, hasContent: !usage.providers.isEmpty,
                              recover: { FleetActivityRecovery.perform($0, model: model) { await usage.refresh() } }) {
                if usage.reduced {
                    Label { Text(UsageContent.reducedNote).fixedSize(horizontal: false, vertical: true) } icon: { Image.trantor(.warning) }
                        .font(.tCallout).foregroundStyle(Palette.text2)
                        .padding(Space.lg).frame(maxWidth: .infinity, alignment: .leading)
                        .background(Palette.panel2, in: RoundedRectangle(cornerRadius: Radius.card))
                        .accessibilityIdentifier("usage.reduced")
                }
                // Ages count on between polls without a poll changing anything.
                TimelineView(.periodic(from: .now, by: 30)) { context in
                    LazyVStack(spacing: Space.md) {
                        ForEach(usage.providers) { provider in
                            UsageCard(provider: provider, takenAt: usage.observed[provider.provider], now: context.date)
                                .readingRow(provider.id)
                        }
                    }
                }
                // A hub that did not send the day's work has not said the day was idle.
                if !usage.reduced { Eyebrow("Last 24 hours").padding(.top, Space.sm).accessibilityAddTraits(.isHeader) }
                if usage.reduced {
                    EmptyView()
                } else if usage.lastDay.isEmpty {
                    Text("No turns in the last 24 hours.").font(.tCallout).foregroundStyle(Palette.text2)
                } else {
                    LazyVStack(spacing: 0) {
                        ForEach(usage.lastDay) { seat in
                            UsageSeatRow(seat: seat).readingRow("seat." + seat.id)
                            if seat.id != usage.lastDay.last?.id { Hairline() }
                        }
                    }
                    .padding(.horizontal, Space.lg)
                    .background(Palette.panel2, in: RoundedRectangle(cornerRadius: Radius.card))
                }
            } empty: {
                StandardEmptyState(title: "No usage yet",
                                   explanation: "The hub has no provider readings yet. A Mac running Trantor sends them.",
                                   actionTitle: "Refresh") { Task { await usage.refresh() } }
            }
        }
    }
}

/// One provider: name, plan and kind, the state, how much is used or left, the reset, and the
/// machine and age of the reading.
struct UsageCard: View {
    @Environment(\.dynamicTypeSize) private var typeSize
    let provider: UsageProvider
    let takenAt: Date?
    let now: Date

    static func accessibilityText(_ p: UsageProvider, takenAt: Date?, now: Date) -> String {
        [UsageReading.name(p), UsageReading.plan(p), UsageReading.state(p, now: now)?.rawValue ?? "",
         UsageReading.headline(p, now: now), UsageReading.resetText(p, now: now) ?? "", UsageReading.otherWindows(p, now: now),
         UsageReading.source(p, takenAt: takenAt, now: now),
         UsageReading.isOld(takenAt: takenAt, now: now) ? "Older than 30 minutes" : ""]
            .filter { !$0.isEmpty }.joined(separator: ", ")
    }

    var body: some View {
        let state = UsageReading.state(provider, now: now)
        let ink: Color = state == .out ? Palette.badText : state == .low ? Palette.warnText : Palette.text
        let tone: MeterTone = state == .out ? .critical : state == .low ? .warning : .normal
        let old = UsageReading.isOld(takenAt: takenAt, now: now)
        let source = UsageReading.source(provider, takenAt: takenAt, now: now)
        let others = UsageReading.otherWindows(provider, now: now)
        VStack(alignment: .leading, spacing: Space.sm) {
            HStack(alignment: .firstTextBaseline, spacing: Space.sm) {
                Text(UsageReading.name(provider)).font(.tHeadline).foregroundStyle(Palette.text).lineLimit(1)
                Spacer(minLength: Space.sm)
                if let state {
                    Chip(state.rawValue, color: state == .ok ? Palette.okText : ink)
                        .accessibilityIdentifier("usage.state.\(provider.provider)")
                }
            }
            let plan = UsageReading.plan(provider)
            if !plan.isEmpty { Text(plan).font(.tCallout).foregroundStyle(Palette.text2).lineLimit(1) }
            (typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: Space.xs))
                : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: Space.sm))) {
                Text(UsageReading.headline(provider, now: now)).font(.tHeadline).foregroundStyle(ink)
                    .fixedSize(horizontal: false, vertical: true)
                if let reset = UsageReading.resetText(provider, now: now) {
                    Text(reset).font(.tCallout).foregroundStyle(Palette.text2).lineLimit(1)
                }
            }
            if let used = UsageReading.usedPercent(provider, now: now) {
                MeterBar(fraction: used / 100, tone: tone)
            }
            if !others.isEmpty { Text(others).font(.tData).foregroundStyle(Palette.text2).lineLimit(1) }
            if !provider.ok, !provider.error.isEmpty {
                Text("Last check failed: \(provider.error)").font(.tCallout).foregroundStyle(Palette.warnText).lineLimit(2)
            }
            if !source.isEmpty || old {
                HStack(spacing: Space.xs) {
                    if old { Image.trantor(.warning).accessibilityHidden(true) }
                    Text(old ? [source, "older than 30 min"].filter { !$0.isEmpty }.joined(separator: " · ") : source).lineLimit(1)
                }
                .font(.tData).foregroundStyle(old ? Palette.warnText : Palette.muted)
            }
        }
        .padding(Space.lg)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Palette.panel2, in: RoundedRectangle(cornerRadius: Radius.card))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Self.accessibilityText(provider, takenAt: takenAt, now: now))
        .accessibilityIdentifier("usage.row.\(provider.provider)")
    }
}

private struct UsageSeatRow: View {
    let seat: UsageSeat

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: Space.sm) {
            VStack(alignment: .leading, spacing: Space.xs) {
                Text(seat.persona.isEmpty ? "Unnamed seat" : seat.persona).font(.tBody).foregroundStyle(Palette.text).lineLimit(1)
                if !seat.project.isEmpty { Text(seat.project).font(.tCallout).foregroundStyle(Palette.text2).lineLimit(1) }
            }
            Spacer(minLength: Space.sm)
            Text("\(seat.turns) \(seat.turns == 1 ? "turn" : "turns") · \(UsageReading.tokens(seat.tokens)) tokens")
                .font(.tData).foregroundStyle(Palette.text2).lineLimit(1)
        }
        .padding(.vertical, Space.md)
        .frame(minHeight: HitTarget.minimum)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("usage.seat.\(seat.id)")
    }
}

/// The one line on Now when a provider is low or out; it opens Fleet > Usage.
struct NowUsageLine: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        if let provider = model.usage.attention() {
            let out = UsageReading.state(provider) == .out
            Button {
                model.selection = .cost
            } label: {
                HStack(spacing: Space.sm) {
                    Image.trantor(.warning).accessibilityHidden(true)
                    Text(UsageReading.line(provider)).font(.tCallout).lineLimit(1).minimumScaleFactor(0.8)
                    Spacer(minLength: Space.xs)
                    Image(systemName: "chevron.right").font(.tCaption).accessibilityHidden(true)
                }
                .foregroundStyle(out ? Palette.badText : Palette.warnText)
                .padding(.horizontal, Space.md)
                .frame(maxWidth: .infinity, minHeight: HitTarget.minimum, alignment: .leading)
                .background(Palette.panel2, in: RoundedRectangle(cornerRadius: Radius.button))
            }
            .buttonStyle(.plain)
            .accessibilityHint("Opens Usage")
            .accessibilityIdentifier("now.usage")
        }
    }
}
