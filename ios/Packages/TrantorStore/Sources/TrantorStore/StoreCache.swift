import Foundation
import HubClient

/// Last known state of a store, kept as one JSON file per store so the app opens with something
/// to show while the hub answers (or when the phone is off the tailnet).
public struct StoreCache: Sendable {
    private struct Envelope<T: Codable>: Codable {
        var savedAt: Date
        var value: T
    }

    public let directory: URL?

    /// `nil` disables caching (tests and previews).
    public init(directory: URL?) { self.directory = directory }

    public static var `default`: StoreCache {
        let base = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first
        return StoreCache(directory: base?.appendingPathComponent("TrantorStores", isDirectory: true))
    }

    private func url(_ name: String) -> URL? {
        let safe = name.map { $0.isLetter || $0.isNumber || $0 == "-" || $0 == "_" ? $0 : "_" }
        return directory?.appendingPathComponent(String(safe) + ".json")
    }

    public func load<T: Codable>(_ type: T.Type, name: String) -> (value: T, savedAt: Date)? {
        guard let url = url(name), let data = try? Data(contentsOf: url) else { return nil }
        let dec = JSONDecoder(); dec.dateDecodingStrategy = .secondsSince1970
        guard let env = try? dec.decode(Envelope<T>.self, from: data) else { return nil }
        return (env.value, env.savedAt)
    }

    public func save<T: Codable>(_ value: T, name: String, at date: Date = Date()) {
        guard let dir = directory, let url = url(name) else { return }
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let enc = JSONEncoder(); enc.dateEncodingStrategy = .secondsSince1970
        if let data = try? enc.encode(Envelope(savedAt: date, value: value)) { try? data.write(to: url, options: .atomic) }
    }

    public func clear() {
        guard let directory else { return }
        try? FileManager.default.removeItem(at: directory)
    }
}

public enum FailureRecovery: String, Equatable, Sendable {
    case retry, pairAgain, openSettings, goBack

    public var label: String {
        switch self {
        case .retry: return "Retry"
        case .pairAgain: return "Pair again"
        case .openSettings: return "Open settings"
        case .goBack: return "Go back"
        }
    }
}

public struct StoreFailure: Equatable, Sendable {
    public let message: String
    public let recovery: FailureRecovery
    private var hubError: HubError?

    public func message(forHub hub: URL?) -> String {
        hubError?.userMessage(forHub: hub) ?? message
    }

    public func offersTailscale(forHub hub: URL?) -> Bool {
        hubError?.isConnectivity == true && HubNetwork.isTailnetHost(hub?.host)
    }

    public init(message: String, recovery: FailureRecovery = .retry) {
        self.message = message; self.recovery = recovery
    }

    public init(_ error: Error) {
        hubError = error as? HubError
        message = hubError?.userMessage ?? error.localizedDescription
        switch error as? HubError {
        case .unauthorized: recovery = .pairAgain
        case .forbidden, .invalidURL: recovery = .openSettings
        case .conflict, .notFound: recovery = .goBack
        default: recovery = .retry
        }
    }
}

public enum LoadingPresentation: Equatable, Sendable {
    case quiet
    case indicator
    case step(String)
    case elapsed(seconds: Int, step: String)
}

/// A refresh preserves its last confirmed data while tracking actual request time.
public struct Freshness: Equatable, Sendable {
    public var lastUpdated: Date?
    public var staleSince: Date?
    public var lastError: String?
    public private(set) var failure: StoreFailure?
    public private(set) var loadingSince: Date?
    public private(set) var loadingStep: String?
    /// The failure a retry in flight is trying to clear, so a screen can keep showing it.
    public private(set) var retryOf: StoreFailure?

    public init(lastUpdated: Date? = nil, staleSince: Date? = nil, lastError: String? = nil) {
        self.lastUpdated = lastUpdated; self.staleSince = staleSince; self.lastError = lastError
        failure = lastError.map { StoreFailure(message: $0) }
    }

    public var isStale: Bool { staleSince != nil }
    public var isLoading: Bool { loadingSince != nil }
    public var hasConfirmedData: Bool { lastUpdated != nil }

    public mutating func begin(step: String, at date: Date = Date()) {
        retryOf = failure ?? retryOf
        loadingSince = date; loadingStep = step; lastError = nil; failure = nil
    }

    public func loadingPresentation(at date: Date = Date()) -> LoadingPresentation {
        guard let loadingSince else { return .quiet }
        let elapsed = max(0, date.timeIntervalSince(loadingSince))
        if elapsed < 1 { return .quiet }
        if elapsed < 3 { return .indicator }
        let step = loadingStep ?? "Waiting for hub"
        if elapsed < 10 { return .step(step) }
        return .elapsed(seconds: Int(elapsed), step: step)
    }

    /// A retry that is given up leaves the failure it was retrying.
    public mutating func cancel() {
        if let retryOf { failure = retryOf; lastError = retryOf.message; self.retryOf = nil }
        loadingSince = nil; loadingStep = nil
    }

    public mutating func fresh(at date: Date = Date()) {
        retryOf = nil
        lastUpdated = date; staleSince = nil; lastError = nil; failure = nil; cancel()
    }

    public mutating func failed(_ error: Error, at date: Date = Date()) {
        if error is CancellationError { cancel(); return }
        failed(StoreFailure(error), at: date)
    }

    public mutating func failed(_ message: String, at date: Date = Date()) {
        failed(StoreFailure(message: message), at: date)
    }

    public mutating func failed(_ failure: StoreFailure, at date: Date = Date()) {
        staleSince = staleSince ?? lastUpdated ?? date
        retryOf = nil; cancel()
        self.failure = failure; lastError = failure.message
    }

    public mutating func fromCache(savedAt: Date) {
        retryOf = nil
        lastUpdated = savedAt; staleSince = savedAt; lastError = nil; failure = nil; cancel()
    }
}
