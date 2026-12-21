// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useControlError } from "./useControlError";

let host: HTMLDivElement;
let root: Root;
let report: (message: string | null) => void;
const timeout = "Codex control timed out; refresh the session before retrying";
function Control({ target, working, activity }: { target: string; working: boolean; activity: string }) {
  const [error, setError] = useControlError(target, working, activity);
  report = setError;
  return <span>{error}</span>;
}
const render = (working = false, activity = "", target = "chat:1") => act(async () => {
  root.render(<Control target={target} working={working} activity={activity} />);
});
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); vi.unstubAllGlobals(); });

it("ignores a late timeout after a working turn has already ended", async () => {
  await render();
  const pendingReply = report;
  await render(true);
  await render(false);
  await act(async () => pendingReply(timeout));
  expect(host.textContent).toBe("");
});

it("ignores a late timeout after assistant output and never displays one while working", async () => {
  await render();
  const pendingReply = report;
  await render(false, "assistant replied");
  await act(async () => pendingReply(timeout));
  expect(host.textContent).toBe("");
  await render(true, "assistant replied");
  await act(async () => report(timeout));
  expect(host.textContent).toBe("");
});

it("keeps unrelated failures visible during activity and isolates errors by session", async () => {
  await render();
  await act(async () => report("Permission denied"));
  await render(true, "assistant replied");
  expect(host.textContent).toBe("Permission denied");
  const oldReply = report;
  await render(false, "", "chat:2");
  await act(async () => oldReply("Old session failed"));
  expect(host.textContent).toBe("");
});
