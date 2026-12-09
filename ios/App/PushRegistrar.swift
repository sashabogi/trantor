import Foundation
import TrantorStore
import UIKit
import UserNotifications

@MainActor
enum PushRegistrar {
    private static let tokenKey = "apnsTokenHex"
    private static var registrationTask: Task<Void, Never>?

    static var storedToken: String? { UserDefaults.standard.string(forKey: tokenKey) }

    #if DEBUG
    private static let environment = "sandbox"
    #else
    private static let environment = "production"
    #endif

    /// Apple hands the token back through didRegister on every call, so this runs on each launch
    /// and each return to the foreground: a token that changed reaches the hub without a re-pair.
    static func requestAuthorizationAndRegister(model: AppModel) async {
        let center = UNUserNotificationCenter.current()
        let granted = (try? await center.requestAuthorization(options: [.alert, .sound, .badge])) ?? false
        model.push.noteAuthorization(granted: granted, hasToken: storedToken != nil)
        if granted { UIApplication.shared.registerForRemoteNotifications() }
    }

    static func didRegister(deviceToken: Data) {
        UserDefaults.standard.set(deviceToken.map { String(format: "%02x", $0) }.joined(), forKey: tokenKey)
    }

    static func didFail(_ error: Error, model: AppModel) {
        // Expected in the simulator and before the App ID has the push capability.
        NSLog("Trantor: remote notification registration failed: \(error.localizedDescription)")
        model.push.noteTokenFailure(error.localizedDescription)
    }

    static func registerWithHubIfPossible(model: AppModel) async {
        guard model.settings.isPaired, !model.isUnpairing,
              let token = storedToken, let api = model.decisions.api,
              let bundleId = Bundle.main.bundleIdentifier else { return }
        let previous = registrationTask
        let task = Task { @MainActor in
            await previous?.value
            guard model.settings.isPaired, !model.isUnpairing else { return }
            do {
                // Establish source privacy before the legacy health-tracked registration. The hub
                // preserves previewMode when that older call omits it; failure stops registration.
                try await api.registerDevice(apnsToken: token, environment: environment, bundleId: bundleId,
                                             name: model.settings.identityName, mutedProjects: model.settings.mutedProjects,
                                             previewMode: model.settings.privatePreviews ? "private" : "project")
                model.settings.systemSurfaceError = nil
                await model.registerPush(token: token, environment: environment, bundleId: bundleId)
            } catch {
                model.settings.systemSurfaceError = "Push preferences were not saved: " + error.localizedDescription
            }
        }
        registrationTask = task
        await task.value
    }

    static func unregisterFromHub(model: AppModel) async throws {
        await registrationTask?.value
        try await model.unregisterPush(token: storedToken)
    }
}
