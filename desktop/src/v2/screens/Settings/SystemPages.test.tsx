// @vitest-environment happy-dom
// #14030: Settings > Agents carries the quiet Agent CLIs list; a below-minimum row carries the
// same Update button, and the sessions still on the old binary are listed here too. IPC fakes only.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mockIPC, clearMocks } from "@tauri-apps/api/mocks";
import type { InvokeArgs } from "@tauri-apps/api/core";
import type { AgentCliCompatibility, AgentCliStaleSessions, AgentCliUpdate } from "../../../shared/api/client";
import { AgentClisCard, HubPage } from "./SystemPages";
// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const row = (over: Partial<AgentCliCompatibility>): AgentCliCompatibility => ({
  cli: "claude",
  label: "Claude Code",
  installed: "2.1.331",
  state: "ok",
  minimum: "2.1.215",
  verifiedUpTo: "2.1.331",
  reason: null,
  updateCommand: "claude update",
  features: [],
  ...over,
});

let host: HTMLDivElement;
let root: Root;
let invokes: Array<{ cmd: string; args?: InvokeArgs }>;
beforeEach(() => { host = document.createElement("div"); document.body.append(host); root = createRoot(host); invokes = []; });
afterEach(() => { act(() => root.unmount()); host.remove(); clearMocks(); });

/** What one mount fakes: the updater's answer and the stale-session report. */
type MountDeps = { update?: AgentCliUpdate; sessions?: AgentCliStaleSessions };

const mount = async (reports: AgentCliCompatibility[], deps: MountDeps = {}) => {
  mockIPC((cmd: string, args?: InvokeArgs) => {
    invokes.push({ cmd, args });
    if (cmd === "agent_cli_compatibility") return reports;
    if (cmd === "agent_cli_update") return deps.update ?? null;
    if (cmd === "agent_cli_stale_sessions") return deps.sessions ?? null;
    return null;
  });
  await act(async () => { root.render(<AgentClisCard key={reports.map(r => r.state).join(",")} />); });
};

describe("AgentClisCard", () => {
  it("lists each CLI's name, version and state in words", async () => {
    await mount([
      row({}),
      row({ cli: "codex", label: "Codex CLI", installed: "2.1.100", state: "below_minimum", reason: "the Mode menu needs 2.1.326 (reads the mode line Claude Code prints under its input box)" }),
    ]);
    const claudeRow = host.querySelector('[data-agent-cli="claude"]');
    expect(claudeRow?.textContent).toContain("Claude Code");
    expect(claudeRow?.textContent).toContain("2.1.331");
    expect(claudeRow?.textContent).toContain("within the verified range (2.1.215–2.1.331)");
    expect(host.querySelector('[data-agent-cli="codex"]')?.textContent).toContain("older than Trantor needs (2.1.215)");
  });

  it("shows all four CLIs with minimum and tested range even when missing", async () => {
    const reports = [
      row({ installed: "2.1.341", verifiedUpTo: "2.1.341" }),
      row({ cli: "codex", label: "Codex", installed: "0.157.0", minimum: "0.157.0", verifiedUpTo: "0.157.0", updateCommand: "codex update" }),
      row({ cli: "opencode", label: "opencode", installed: null, state: "not_installed", minimum: "1.16.2", verifiedUpTo: "1.16.2", updateCommand: "opencode upgrade" }),
      row({ cli: "kimi", label: "Kimi", installed: null, state: "not_installed", minimum: "2.7.2", verifiedUpTo: "2.10.0", updateCommand: "kimi upgrade --yes" }),
    ];
    await mount(reports);
    for (const report of reports) {
      const element = host.querySelector(`[data-agent-cli="${report.cli}"]`);
      expect(element?.textContent).toContain(report.label);
      expect(element?.textContent).toContain(`Minimum ${report.minimum}`);
      expect(element?.textContent).toContain(`Tested ${report.minimum}–${report.verifiedUpTo}`);
      expect(element?.textContent).toContain(report.installed ?? "not installed");
      expect(element?.querySelector("button")?.title).toBe(`Runs ${report.updateCommand}`);
    }
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-agent-cli="codex"] button')?.click(); });
    expect(invokes.filter(i => i.cmd === "agent_cli_update")).toEqual([{ cmd: "agent_cli_update", args: { cli: "codex" } }]);
  });

  it("omits Update when there is no confirmed command", async () => {
    await mount([row({ updateCommand: null })]);
    expect(host.querySelector('[data-agent-cli="claude"] button')).toBeNull();
  });

  it("says not installed plainly when the CLI is absent", async () => {
    await mount([row({ installed: null, state: "not_installed" })]);
    expect(host.querySelector('[data-agent-cli="claude"]')?.textContent).toContain("not installed");
  });

  it("keeps newer-than-verified a quiet line, never an alert", async () => {
    await mount([row({ installed: "2.1.400", state: "newer_than_verified", reason: "newer than the newest release Trantor has verified (2.1.331)" })]);
    expect(host.querySelector('[data-agent-cli="claude"]')?.textContent).toContain("newer than the verified range (up to 2.1.331)");
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it("says it is still reading while the rows load", async () => {
    mockIPC(() => new Promise(() => {}));
    await act(async () => { root.render(<AgentClisCard />); });
    expect(host.textContent).toContain("Reading installed agent CLIs…");
  });

  it("a below-minimum row carries the same Update button, which runs the CLI's own updater", async () => {
    await mount([row({ installed: "2.1.100", state: "below_minimum", reason: "the Mode menu needs 2.1.326" })],
      { update: { ok: true, before: "2.1.100", after: "2.1.331", output: "updated" } });
    const button = [...host.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent === "Update Claude Code");
    expect(button).not.toBeNull();
    await act(async () => { button?.click(); });
    expect(invokes.filter(i => i.cmd === "agent_cli_update")).toEqual([{ cmd: "agent_cli_update", args: { cli: "claude" } }]);
    expect(host.querySelector('[data-agent-cli="claude"]')?.textContent).toContain("updated 2.1.100 to 2.1.331");
  });

  it("lists the sessions still on the old binary, with the machine-local footer", async () => {
    await mount([row({})], {
      sessions: {
        rows: [
          { project: "trantor", seat: "orchestrator", restart: "handoff", stale: "before_update" },
          { project: "example-project-a", seat: "codex", restart: "agents", stale: "may_be_old" },
        ],
        machinesNotChecked: ["remotehost"],
      },
    });
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });
    const list = host.querySelector('[data-agent-cli-sessions="claude"]');
    expect(list?.textContent).toContain("trantor");
    expect(list?.textContent).toContain("started before the update");
    expect(list?.textContent).toContain("restart it from Agents");
    expect(list?.textContent).toContain("not checked on remotehost");
    expect(invokes.filter(i => i.cmd === "agent_cli_stale_sessions")).toEqual([{ cmd: "agent_cli_stale_sessions", args: { cli: "claude" } }]);
  });

  it("an ok row offers its confirmed Update button", async () => {
    await mount([row({})]);
    expect([...host.querySelectorAll("button")].find(b => b.textContent === "Update Claude Code")).toBeDefined();
  });
});


it("distinguishes a failed hub-list read from an empty list and retries", async () => {
  let fail = true;
  mockIPC(command => {
    if (command === "known_projects") {
      if (fail) throw new Error("Project registry unavailable");
      return [];
    }
    return null;
  });
  await act(async () => root.render(<HubPage />));
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("Project registry unavailable");
  expect(host.textContent).not.toContain("Start a project");
  fail = false;
  await act(async () => [...host.querySelectorAll("button")].find(b => b.textContent === "Retry")?.click());
  expect(host.querySelector('[role="alert"]')).toBeNull();
});
