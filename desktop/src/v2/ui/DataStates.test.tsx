// @vitest-environment happy-dom
import { act, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LoadingState, Spinner } from "./Spinner";
import { Skeleton } from "./Skeleton";
import { EmptyState } from "./EmptyState";
import { ErrorState } from "./ErrorState";
import { Button } from "./Button";
import { setAppearance } from "./appearance";
// SAFETY: React's act flag is a test-only global.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.useFakeTimers();
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value) });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => { root.unmount(); setAppearance({ vitality: "standard" }); }); host.remove(); vi.useRealTimers(); vi.unstubAllGlobals(); });
const render = (node: ReactNode) => act(() => root.render(node));
const advance = (ms: number) => act(() => vi.advanceTimersByTime(ms));
describe("Data states", () => {
  it("retains content, waits 1s for a local indicator, adds a step at 3s and safe recovery at 10s", () => {
    const cancel = vi.fn();
    render(<LoadingState loading label="Loading cards…" step="Waiting for the hub" onCancel={cancel} stale><p>Last cards</p></LoadingState>);
    expect(host.querySelector('[aria-busy="true"]')).not.toBeNull(); expect(host.textContent).toContain("Last cards");
    advance(999); expect(host.textContent).not.toContain("Loading cards…");
    advance(1); expect(host.textContent).toContain("Loading cards…"); expect(host.textContent).not.toContain("Waiting for the hub");
    advance(2000); expect(host.textContent).toContain("Waiting for the hub"); expect(host.querySelector("progress")).toBeNull();
    advance(7000); expect(host.textContent).toContain("10s elapsed"); expect(host.querySelector("progress")).toBeNull();
    act(() => host.querySelector("button")!.click()); expect(cancel).toHaveBeenCalledOnce();
    advance(30000); expect(host.textContent).not.toContain("failed"); expect(host.textContent).not.toContain("%");
  });
  it("does not flash for subsecond requests, announces completion and resets each request", () => {
    const draw = (loading: boolean) => render(<LoadingState loading={loading} label="Loading cards…" skeleton={<Skeleton />} completionLabel="Cards loaded" />);
    draw(true); advance(500); draw(false);
    expect(host.querySelector('[aria-hidden="true"]')).toBeNull(); expect(host.querySelector('[role="status"]')?.textContent).toBe("Cards loaded");
    draw(true); advance(1000); expect(host.querySelector('[aria-hidden="true"]')).not.toBeNull();
    draw(false); draw(true); expect(host.querySelector('[data-loading-phase="pending"]')).not.toBeNull();
  });
  it("shows only supplied measured progress and can suppress telemetry announcements", () => {
    render(<LoadingState loading label="Fetching files" progress={{ value: 2, max: 8 }} announce={false} />);
    advance(3000); expect(host.querySelector("progress")?.value).toBe(2); expect(host.querySelector("progress")?.max).toBe(8);
    expect(host.querySelector('[role="status"]')).toBeNull(); expect(host.querySelector("svg")).toBeNull();
    render(<LoadingState loading label="Fetching files" progress={{ value: NaN, max: 8 }} />); expect(host.querySelector("progress")).toBeNull();
  });
  it("suppresses duplicate submissions before the 1s indicator appears", () => {
    const submit = vi.fn();
    function Operation() {
      const [busy, setBusy] = useState(false);
      return <><Button busy={busy} onClick={() => { submit(); setBusy(true); }}>Refresh</Button><LoadingState loading={busy} label="Refreshing…" /></>;
    }
    render(<Operation />); const button = host.querySelector("button")!; button.focus();
    act(() => button.click()); act(() => button.click());
    expect(submit).toHaveBeenCalledOnce(); expect(document.activeElement).toBe(button); expect(host.textContent).not.toContain("Refreshing…");
  });
  it("keeps loading legible without motion in Calm", () => {
    render(<Spinner label="Checking health…" />); act(() => setAppearance({ vitality: "calm" }));
    expect(host.querySelector("svg")?.classList.contains("animate-spin")).toBe(false); expect(host.textContent).toBe("Checking health…");
  });
  it("distinguishes empty, failed and unavailable recovery without inventing retry", () => {
    const recover = vi.fn();
    render(<EmptyState title="No matching cards" action={{ label: "Clear filters", onClick: recover }} />);
    expect(host.querySelectorAll("button")).toHaveLength(1); act(() => host.querySelector("button")!.click()); expect(recover).toHaveBeenCalledOnce();
    render(<ErrorState title="Hub disconnected" detail="Connection refused" stale onRetry={recover} />);
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Showing last known data"); expect(host.querySelector("button")?.textContent).toBe("Retry");
    render(<ErrorState title="Sign in required" action={{ label: "Sign in", onClick: recover }} onRetry={recover} announce={false} />);
    expect(host.querySelector("button")?.textContent).toBe("Sign in"); expect(host.querySelector('[role="alert"]')).toBeNull();
    render(<EmptyState title="All caught up" />); expect(host.querySelector("button")).toBeNull();
  });
});
