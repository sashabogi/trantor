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
  previewStore.opened(project, "orchestrator", "http://localhost:3000/");
  expect(send.mock.calls[send.mock.calls.length - 1][1]).toHaveLength(2);
  previewStore.end(project, "orchestrator");
  previewStore.end(project, "codex-14");
  expect(send).toHaveBeenLastCalledWith(project, []);
  disconnect();
});
