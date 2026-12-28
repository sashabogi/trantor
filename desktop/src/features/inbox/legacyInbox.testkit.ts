import { mockIPC } from "@tauri-apps/api/mocks";

/** Existing Inbox fixtures describe a hub without the new route; exercise the real 404 fallback. */
export function mockLegacyInboxIPC(callback: Parameters<typeof mockIPC>[0], options?: Parameters<typeof mockIPC>[1]) {
  mockIPC((command, args) => {
    if (command === "hub_request" && args && "path" in args && args.path === "/needs-you") {
      return { status: 404, body: JSON.stringify({ error: "not found" }) };
    }
    return callback(command, args);
  }, options);
}
