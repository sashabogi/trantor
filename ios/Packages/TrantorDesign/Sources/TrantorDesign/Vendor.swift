import SwiftUI

/// The agent vendor a seat runs. Vendor lives on the astronaut's visor and nowhere else: it never
/// encodes state, and state colour never encodes vendor.
public enum Vendor: Hashable, Sendable {
    case claude, codex, kimi, glm, deepseek, qwen
    /// A helper runs whatever command it was given: it wears a terminal prompt.
    case helper
    /// An unknown harness: a neutral visor with a two-letter monogram.
    case other(String)

    public static let known: [Vendor] = [.claude, .codex, .kimi, .glm, .deepseek, .qwen]

    /// The vendor for a seat or session id, matching the desktop `brandFor`: "codex-8:trantor" is Codex,
    /// "glm-5" is GLM, "orchestrator" and a Mac host session are Claude. The -N instance suffix is
    /// stripped before the lookup.
    public init(seat: String) {
        let head = (seat.split(separator: ":", omittingEmptySubsequences: false).first.map(String.init) ?? seat)
            .lowercased().trimmingCharacters(in: .whitespaces)
        let base = head.replacingOccurrences(of: #"-\d+$"#, with: "", options: .regularExpression)
        switch base {
        case "claude", "anthropic", "orchestrator", "opus", "sonnet": self = .claude
        case "codex", "openai", "gpt": self = .codex
        case "kimi", "moonshot": self = .kimi
        case "glm", "zai", "z.ai", "zhipu": self = .glm
        case "deepseek": self = .deepseek
        case "qwen": self = .qwen
        case "helper": self = .helper
        default:
            if Vendor.isHostIdentity(head) { self = .claude } else { self = .other(base) }
        }
    }

    /// A Mac host session (the orchestrator runs Claude), per the desktop `isHostIdentity` legacy rule.
    static func isHostIdentity(_ head: String) -> Bool {
        head.range(of: #"^(macbook|imac|mac[-.]|.*\.local$)|@"#, options: [.regularExpression, .caseInsensitive]) != nil
    }

    public var label: String {
        switch self {
        case .claude: return "Claude"
        case .codex: return "Codex"
        case .kimi: return "Kimi"
        case .glm: return "GLM"
        case .deepseek: return "DeepSeek"
        case .qwen: return "Qwen"
        case .helper: return "Helper"
        case .other(let name): return name.isEmpty ? "Unknown" : name
        }
    }

    /// The two-letter fallback drawn when there is no mark (and the board's "fallback" column).
    public var monogram: String {
        switch self {
        case .claude: return "CL"
        case .codex: return "CX"
        case .kimi: return "KM"
        case .glm: return "GL"
        case .deepseek: return "DS"
        case .qwen: return "QW"
        case .helper: return "›_"
        case .other(let name):
            let letters = name.filter { $0.isLetter || $0.isNumber }
            return letters.isEmpty ? "?" : String(letters.prefix(2)).uppercased()
        }
    }

    /// The visor solid. Light visors are the dark hue at luminance 0.21: dark ink holds about 5:1 and the
    /// visor holds 3:1 on bg, panel and card. Unknown vendors sit on the neutral `raised` track.
    public var visor: ColorToken {
        switch self {
        case .claude: return ColorToken(dark: 0xD97757, light: 0xC46445)
        case .codex: return ColorToken(dark: 0x4DD6A8, light: 0x009168)
        case .kimi: return ColorToken(dark: 0x8B8BF5, light: 0x7573DB)
        case .glm: return ColorToken(dark: 0x5EA0F5, light: 0x3F80D3)
        case .deepseek: return ColorToken(dark: 0x5786FE, light: 0x4B78EF)
        case .qwen: return ColorToken(dark: 0xB484E8, light: 0x9969CB)
        case .helper, .other: return Tokens.raised
        }
    }

    /// Codex's visor is a vertical gradient from `visor` to this stop.
    public var visorGradientEnd: ColorToken? {
        self == .codex ? ColorToken(dark: 0x3FA8F0, light: 0x0585CB) : nil
    }

    /// The ink drawn on the visor: dark for vendor solids, text colour on the neutral track.
    public var markInk: ColorToken {
        switch self {
        case .helper, .other: return Tokens.text
        default: return Tokens.astroMarkInk
        }
    }

    var mark: VendorMarkData? {
        switch self {
        case .claude: return VendorMarks.claude
        case .codex: return VendorMarks.codex
        case .kimi: return VendorMarks.kimi
        case .glm: return VendorMarks.glm
        case .deepseek: return VendorMarks.deepseek
        case .qwen: return VendorMarks.qwen
        case .helper, .other: return nil
        }
    }
}
