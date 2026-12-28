// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { InboxList } from "./InboxList";
import type { InboxItem } from "./model";

// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const base = { project: "tidepool", from: "claude:tidepool", ts: Date.now(), title: "Choose the next step", unblocks: 1, unblockLabel: "Waiting on you" };
const items: InboxItem[] = [
  { ...base, key: "ask", kind: "question", stale: { stale: false }, message: { id: 1, project: base.project, from: base.from, to: "owner", text: base.title, kind: "ask", ts: base.ts } },
  { ...base, key: "hold", kind: "collision", hold: { id: 1, project: base.project, session: base.from, other: "codex", file: "main.ts", ts: base.ts, status: "pending" } },
  { ...base, key: "proposal", kind: "proposal", proposal: { id: 1, project: base.project, session: base.from, scope: "Deploy", condition: "Ready", exclusions: "None", ts: base.ts, status: "pending" } },
  { ...base, key: "approval", kind: "capture", pending: [], waiting: [{ id: 1, project: base.project, title: "Ticket", status: "todo", needsApproval: true }] },
  ...(["question", "terminal"] as const).map(kind => ({ ...base, key: kind, kind: "chat" as const,
    chat: { ...base, id: kind, kind, answer: { path: "/session/answer", body: { project: base.project, session: "main", toolId: kind } }, detail: {} } })),
  { ...base, key: "intake", project: "", kind: "capture", waiting: [], pending: [{ intake_id: 1, session: { id: "recording", title: "Recording" }, title: "Ticket", ts: base.ts }] },
];
const kinds = ["Question", "Collision", "Proposal", "Ticket", "Question", "Terminal prompt", "Ticket"];
let host: HTMLDivElement, root: Root;
beforeEach(() => {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key), clear: () => storage.clear(), key: () => null, length: 0 });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

it.each(items.map((item, index) => ({ item, kind: kinds[index] })))("puts a bold project before $item.key kind and asker", ({ item, kind }) => {
  act(() => root.render(<InboxList items={[item]} filter="needs" selected={null} search="" sort="newest" peers={[]}
    onSearch={vi.fn()} onSort={vi.fn()} onSelect={vi.fn()} onClearStale={vi.fn()} />));
  const row = host.querySelector(`[data-inbox-key="${item.key}"]`)!;
  const project = row.querySelector(`[title="${item.project || "No project"}"]`)!;
  expect(project).not.toBeNull();
  expect(project.classList.contains("font-semibold")).toBe(true);
  expect(project.parentElement?.textContent).toMatch(new RegExp(`^${item.project || "No project"}·${kind}·claude`));
});
