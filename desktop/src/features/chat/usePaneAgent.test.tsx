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
function Identity({ pane, transport = invoke }: { pane: string | null; transport?: typeof invoke }) {
  const agent = usePaneAgent(pane, transport);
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

it("keeps the agent it knows while herdr is too slow to answer", async () => {
  await render("orch-pane");
  read.mockRejectedValue("slow");
  await act(async () => vi.advanceTimersByTimeAsync(6_000));
  expect(host.textContent).toBe("claude");
  read.mockReset().mockImplementation(async () => agent);
  agent = null;
  await act(async () => vi.advanceTimersByTimeAsync(2_000));
  expect(host.textContent).toBe("unknown");
});

it("clears a stale identity if herdr becomes unreachable", async () => {
  await render("orch-pane");
  read.mockRejectedValueOnce(new Error("unreachable"));
  await act(async () => vi.advanceTimersByTimeAsync(2_000));
  expect(host.textContent).toBe("unknown");
});


it("shares reads with a second observer and keeps polling until the last one leaves", async () => {
  await act(async () => root.render(<><Identity pane="shared" /><Identity pane="shared" /></>));
  expect(read).toHaveBeenCalledTimes(1);
  expect(host.textContent).toBe("claudeclaude");
  await act(async () => root.render(<Identity pane="shared" />));
  agent = "codex";
  await act(async () => vi.advanceTimersByTimeAsync(2_000));
  expect(read).toHaveBeenCalledTimes(2);
  expect(host.textContent).toBe("codex");
  await act(async () => root.render(null));
  await act(async () => vi.advanceTimersByTimeAsync(10_000));
  expect(read).toHaveBeenCalledTimes(2);
});

it("keeps injected transports and different pane surfaces independent", async () => {
  const otherCalls = vi.fn();
  const otherTransport = <T,>() => { otherCalls(); return invoke<T>(); };
  read.mockResolvedValueOnce("claude").mockResolvedValueOnce("codex").mockResolvedValueOnce("kimi");
  await act(async () => root.render(<>
    <Identity pane="shared" /><Identity pane="shared" transport={otherTransport} /><Identity pane="other" />
  </>));
  expect(read).toHaveBeenCalledTimes(3);
  expect(otherCalls).toHaveBeenCalledTimes(1);
  expect(host.textContent).toBe("claudecodexkimi");
});

it("discards a late response when the same surface is subscribed again", async () => {
  let finish: (value: string) => void = () => {};
  read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await render("same-pane");
  await render(null);
  agent = "codex";
  await render("same-pane");
  expect(host.textContent).toBe("codex");
  await act(async () => finish("claude"));
  expect(host.textContent).toBe("codex");
  await act(async () => vi.advanceTimersByTimeAsync(2_000));
  expect(read).toHaveBeenCalledTimes(3);
});
