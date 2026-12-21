// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { usePaneAgent } from "./usePaneAgent";

let host: HTMLDivElement;
let root: Root;
let agent: string | null;
const read = vi.fn(async () => agent);
// SAFETY: the hook only invokes pane_agent, whose IPC result is a nullable string.
const invoke = async <T,>() => await read() as T;
function Identity({ pane }: { pane: string | null }) {
  const agent = usePaneAgent(pane, invoke);
  return <span>{agent ?? "unknown"}</span>;
}
const render = (pane: string | null) => act(async () => root.render(<Identity pane={pane} />));
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  root = createRoot(host);
  agent = "claude";
  read.mockClear();
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("updates when the same pane switches providers and clears when its agent exits", async () => {
  await render("orch-pane");
  expect(host.textContent).toBe("claude");
  agent = "codex";
  await act(async () => vi.advanceTimersByTimeAsync(2_000));
  expect(host.textContent).toBe("codex");
  agent = null;
  await act(async () => vi.advanceTimersByTimeAsync(2_000));
  expect(host.textContent).toBe("unknown");
});

it("ignores a late reply after switching panes and stops reading without a live pane", async () => {
  let finish: (value: string) => void = () => {};
  read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await render("old-pane");
  agent = "codex";
  await render("new-pane");
  expect(host.textContent).toBe("codex");
  await act(async () => finish("claude"));
  expect(host.textContent).toBe("codex");
  await render(null);
  expect(host.textContent).toBe("unknown");
  const calls = read.mock.calls.length;
  await act(async () => vi.advanceTimersByTimeAsync(10_000));
  expect(read).toHaveBeenCalledTimes(calls);
});

it("clears a stale identity if herdr becomes unreachable", async () => {
  await render("orch-pane");
  read.mockRejectedValueOnce(new Error("unreachable"));
  await act(async () => vi.advanceTimersByTimeAsync(2_000));
  expect(host.textContent).toBe("unknown");
});
