// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { HubClient, type HubEvent } from "../../shared/api/client";
import { Feed } from "./Feed";

// SAFETY: React uses this test-only flag to track updates inside act.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class FeedClient extends HubClient {
  incoming: (event: HubEvent) => void = () => {};
  override streamEvents(callback: (event: HubEvent) => void) {
    this.incoming = callback;
    return () => {};
  }
}

it("requests a person feed and keeps live telemetry out of its window", async () => {
  const paths: string[] = [];
  const client = new FeedClient("http://hub.test", async ({ path }) => {
    paths.push(path);
    return { status: 200, body: JSON.stringify({ events: [{ id: 1, ts: 1, type: "moved", project: "sample", by: "worker", taskId: 12,
      activityText: "worker moved card #12: Fix Activity to testing" }] }) };
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  mockIPC(command => { if (command === "machine_id") return "studio"; });
  try {
    await act(async () => { root.render(<Feed client={client} project="sample" lens="feed" onLens={() => {}} />); });
    expect(host.textContent).toContain("worker moved card #12: Fix Activity to testing");
    expect(paths[0]).toContain("audience=person");
    expect(paths[0]).toContain("limit=500");
    await act(async () => {
      for (let id = 2; id < 602; id++) client.incoming({ id, ts: id, type: "relay.call", project: "sample", by: "worker" });
      client.incoming({ id: 602, ts: 602, type: "created", project: "sample", by: "worker", taskId: 13, title: "Review feed" });
    });
    expect(host.textContent).toContain("worker created card #13: Review feed");
    expect(host.textContent).toContain("worker moved card #12: Fix Activity to testing");
    expect(host.textContent).not.toContain("relay.call");
  } finally {
    await act(async () => { root.unmount(); });
    host.remove(); clearMocks();
  }
});
