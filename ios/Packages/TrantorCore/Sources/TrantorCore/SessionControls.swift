import Foundation

public struct SessionControlChoice: Codable, Equatable, Identifiable, Sendable {
    public let value: String
    public let label: String
    public var id: String { value }
    public init(value: String, label: String) { self.value = value; self.label = label }
}

/// Choices and state reported by the desktop hosting this session.
public struct SessionControls: Codable, Equatable, Sendable {
    public var models: [SessionControlChoice]
    public var modes: [SessionControlChoice]
    public var permissions: [SessionControlChoice]
    public var mode: String?
    public var permission: String?
    public init(models: [SessionControlChoice] = [], modes: [SessionControlChoice] = [],
                permissions: [SessionControlChoice] = [], mode: String? = nil, permission: String? = nil) {
        self.models = models; self.modes = modes; self.permissions = permissions
        self.mode = mode; self.permission = permission
    }
    enum CodingKeys: String, CodingKey { case models, modes, permissions, mode, permission }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        models = c.lenientArray(SessionControlChoice.self, .models)
        modes = c.lenientArray(SessionControlChoice.self, .modes)
        permissions = c.lenientArray(SessionControlChoice.self, .permissions)
        mode = try? c.decode(String.self, forKey: .mode)
        permission = try? c.decode(String.self, forKey: .permission)
    }
}

public enum SessionControlDial: String, Sendable { case model, mode, permission }
