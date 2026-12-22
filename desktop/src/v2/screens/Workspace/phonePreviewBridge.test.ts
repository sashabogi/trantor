import { expect, it, vi } from "vitest";
import { createPreviewStore, connectPhonePreviews, type PhonePreviewTarget } from "./previewStore";

it("publishes checkout and seat targets, excludes remote machines, and clears stopped targets", () => {
  const project = "phone-bridge-test";
  const previewStore = createPreviewStore();
  const send = vi.fn<(project: string, targets: PhonePreviewTarget[]) => Promise<void>>(async () => {});
  const disconnect = connectPhonePreviews(previewStore, send);
  previewStore.detect(project, "orchestrator", "main checkout", "http://localhost:3000/", "vite");
  previewStore.detect(project, "codex-14", "codex-14", "http://localhost:4000/", "next");
  previewStore.detect(project, "remote-seat", "remote", "http://localhost:5000/", "vite", "server");
  expect(send).toHaveBeenLastCalledWith(project, [
    { seat: "orchestrator", url: "http://localhost:3000/", title: "main checkout: vite" },
    { seat: "codex-14", url: "http://localhost:4000/", title: "codex-14: next" },
  ]);
  // #17679: a server found by its process is sent with its port, so a named address stays one target.
  previewStore.found(project, { servers: [{ seat: "orchestrator", port: 3100, url: "http://shop.localhost:1355/", tool: "dev server", address: "127.0.0.1", shared: false }], waiting: [3000, 4000] });
  expect(send.mock.calls[send.mock.calls.length - 1][1]).toContainEqual({ seat: "orchestrator", url: "http://shop.localhost:1355/", title: "main checkout: dev server", port: 3100 });
  previewStore.dropFound(project);
  previewStore.opened(project, "orchestrator", "http://localhost:3000/");
  expect(send.mock.calls[send.mock.calls.length - 1][1]).toHaveLength(2);
  previewStore.end(project, "orchestrator");
  previewStore.end(project, "codex-14");
  expect(send).toHaveBeenLastCalledWith(project, []);
  disconnect();
});
