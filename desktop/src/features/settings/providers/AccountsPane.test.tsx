// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AccountsPane } from "./AccountsPane";
import { createProviderAccountsApi, providerStatus, providerVerify, PROVIDER_STATES, type ProviderAccountsApi, type ProviderState, type ProviderStatus } from "./providerStatus";
import { publishTrantorCliCompatibility } from "../../../shared/api/trantorCliCompatibility";
import { createMachineLogins, type MachineLogins } from "../../machines/loginStore";
import { stateLabel, stateReason } from "./ProviderRow";

// SAFETY: React's act() reads this flag off globalThis; the cast adds the one key TS does not know.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const row = (state: ProviderState, index = 0): ProviderStatus => ({
  provider: state === "connected" ? "codex" : `provider-${index}`,
  label: state === "connected" ? "Codex" : `Provider ${index}`,
  kind: state === "connected" ? "windows" : "quota",
  connect: state === "connected" ? "cli-login" : "api-key",
  binary: { name: `cli-${index}`, installed: state !== "not_installed", path: state === "not_installed" ? null : `/usr/bin/cli-${index}` },
  auth: { artifact: `/account/auth-${index}.json`, present: state === "connected", mode: state === "connected" ? "chatgpt" : null },
  state,
  reason: `${state} reason`,
  usage: state === "connected" ? { provider: "codex", label: "Codex", kind: "subscription", ok: true, low: false, plan: "Pro" } : null,
  actions: state === "connected" ? ["login", "recheck", "remove"] : ["paste-key", "recheck", "remove"],
});

const signedOutAgy: ProviderStatus = { ...row("not_logged_in"), provider: "agy", label: "Gemini (Antigravity)", connect: "cli-login" };

const apiFor = (providers: ProviderStatus[]) => ({
  status: vi.fn(async () => ({ available: true as const, providers })),
  login: vi.fn(async () => {}),
  verifyKey: vi.fn(async (provider: string) => providers.find(row => row.provider === provider) ?? providers[0]),
  saveKey: vi.fn(async () => {}),
  remove: vi.fn(async () => {}),
}) satisfies ProviderAccountsApi;

const compatibleCli = {
  installed: "0.18.47",
  minimum: "0.18.47",
  compatible: true,
  reason: null,
};

const statusCommands = (status: (command: "provider_status") => Promise<string>) => ({
  compatibility: async () => compatibleCli,
  status,
});

describe("Settings Accounts pane", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  const mount = async (api: ProviderAccountsApi, logins?: MachineLogins) => {
    await act(async () => {
      root.render(<AccountsPane project="drills" api={api} logins={logins} />);
      await Promise.resolve();
    });
  };

  const button = (label: string) => [...host.querySelectorAll("button")].find(b => b.textContent?.includes(label));
  const click = async (el: Element | undefined | null) => {
    if (!el) throw new Error("button not found");
    await act(async () => { el.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  };

  // SAFETY: React tracks value writes through the prototype setter; this is the exact browser
  // input boundary the component listens to, and `input` is selected from an <input> element.
  const typeInto = async (input: HTMLInputElement, value: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };

  it("renders every provider state as a one-line row with its reason and honest usage", async () => {
    const providers = PROVIDER_STATES.map(row);
    await mount(apiFor(providers));

    for (const status of providers) {
      const rendered = host.querySelector(`[data-state="${status.state}"]`);
      expect(rendered).toBeTruthy();
      expect(rendered?.textContent).toContain(stateLabel(status.state));
      expect(rendered?.textContent).toContain(stateReason(status));
      expect(rendered?.querySelector(`[aria-label="Re-check ${status.label}"]`)).toBeTruthy();
      expect(Boolean(rendered?.querySelector(`[aria-label="Remove ${status.label}"]`))).toBe(status.auth.present);
    }
    expect(host.querySelector('[data-state="connected"]')?.textContent).toContain("plan");
  });

  it("renders an unavailable state and recovers when the provider invoke rejects", async () => {
    const status = row("connected");
    let unavailable = true;
    const run = vi.fn(async () => {
      if (unavailable) throw new Error("installed CLI has no provider command");
      return JSON.stringify([status]);
    });
    const api = { ...apiFor([]), status: () => providerStatus(statusCommands(run)) };
    await mount(api);

    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Status unavailable: installed CLI has no provider command");
    unavailable = false;
    await click(button("Re-check"));
    expect(run).toHaveBeenCalledTimes(2);
    expect(host.querySelector('[data-provider="codex"]')).toBeTruthy();
  });

  it("renders an unavailable state when provider status returns non-JSON output", async () => {
    const run = vi.fn(async () => "unknown command: provider status");
    const api = { ...apiFor([]), status: () => providerStatus(statusCommands(run)) };
    await mount(api);

    const alert = host.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("Status unavailable: provider status returned invalid JSON");
    expect(alert?.textContent).toContain("unknown command: provider status");
    expect(button("Re-check")).toBeTruthy();
  });

  it("renders the Rust minimum-version reason before invoking unsupported provider status", async () => {
    const run = vi.fn(async () => JSON.stringify([row("connected")]));
    const api = {
      ...apiFor([]),
      status: () => providerStatus({
        compatibility: async () => ({
          installed: "0.18.40",
          minimum: "0.18.47",
          compatible: false,
          reason: "trantor CLI 0.18.40 is older than this app needs (0.18.47); run: npm i -g trantor@0.18.47",
        }),
        status: run,
      }),
    };
    await mount(api);

    expect(host.querySelector('[role="alert"]')?.textContent).toContain("trantor CLI 0.18.40 is older than this app needs (0.18.47)");
    expect(host.textContent).toContain("npm i -g trantor@0.18.47");
    expect(run).not.toHaveBeenCalled();
  });

  it("checks the declared minimum again before every Accounts action", async () => {
    const reason = "trantor CLI 0.18.46 is older than this app needs (0.18.47); run: npm i -g trantor@0.18.47";
    const compatibility = vi.fn(async () => ({
      installed: "0.18.46",
      minimum: "0.18.47",
      compatible: false,
      reason,
    }));
    const invoked = vi.fn();
    const run = <T,>(command: string): Promise<T> => {
      invoked(command);
      return Promise.reject(new Error("version gate allowed an invoke"));
    };
    const api = createProviderAccountsApi(compatibility, run);

    await expect(api.login("codex", "drills")).rejects.toThrow(reason);
    await expect(api.verifyKey("zai", "candidate-key")).rejects.toThrow(reason);
    await expect(api.saveKey("zai", "candidate-key")).rejects.toThrow(reason);
    await expect(api.remove("codex")).rejects.toThrow(reason);

    expect(compatibility).toHaveBeenCalledTimes(4);
    expect(invoked).not.toHaveBeenCalled();
  });

  it("renders an action-time compatibility rejection in the existing banner", async () => {
    const api = apiFor([signedOutAgy]);
    api.login.mockRejectedValue(new Error("trantor CLI 0.18.46 is older than this app needs (0.18.47)"));
    await mount(api);

    await click(button("Sign in"));

    expect(host.querySelector('[role="alert"]')?.textContent).toContain("trantor CLI 0.18.46 is older than this app needs (0.18.47)");

    await act(async () => { publishTrantorCliCompatibility(compatibleCli); await Promise.resolve(); });
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.querySelector('[data-provider="agy"]')).toBeTruthy();
  });

  it("clears the older-CLI status error and reloads as soon as a compatibility check passes", async () => {
    let compatible = false;
    const status = row("connected");
    const api = {
      ...apiFor([]),
      status: vi.fn(async () => compatible
        ? { available: true as const, providers: [status] }
        : { available: false as const, reason: "trantor CLI 0.18.40 is older than this app needs (0.18.47); run: npm i -g trantor@0.18.47" }),
    };
    await mount(api);
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("older than this app needs");

    compatible = true;
    await act(async () => { publishTrantorCliCompatibility(compatibleCli); await Promise.resolve(); });
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.querySelector('[data-provider="codex"]')).toBeTruthy();
    expect(api.status).toHaveBeenCalledTimes(2);
  });

  it("mirrors the Orca pane heading and provider section hierarchy", async () => {
    const providers = [row("connected"), { ...row("not_logged_in", 1), provider: "zai", label: "Z.ai (GLM)" }];
    await mount(apiFor(providers));

    expect(host.textContent).toContain("AI Provider Accounts");
    expect(host.textContent).toContain("Optional");
    expect(host.querySelectorAll("section[data-provider]")).toHaveLength(2);
    expect(host.querySelector('[data-provider="codex"]')?.textContent).toContain("System default");
    expect(host.querySelector('[data-provider="zai"]')?.textContent).toContain("API key");
  });

  it("shows the next step and documentation inside every provider section", async () => {
    const status = { ...row("not_installed", 1), provider: "codex", label: "Codex", connect: "cli-login" as const };
    await mount(apiFor([status]));
    const section = host.querySelector(`[data-provider="${status.provider}"]`);
    expect(section?.textContent).toContain("Codex isn't installed on this Mac.");
    expect(section?.querySelector(`a[aria-label="${status.label} documentation"]`)).toBeTruthy();
  });

  it("says on the card that a sign-in didn't work after its window was closed, and names no file", async () => {
    let exit: (code: number) => void = () => {};
    const opened = vi.fn(), logins = createMachineLogins({ open: async (_machine, _agent, _bytes, ended) => { opened(); exit = ended; return { sub: 1, leave: () => {}, stop: async () => {} }; }, check: async (_machine, _agent, ended) => ended === 0 });
    await mount(apiFor([{ ...row("unknown", 1), provider: "kimi", label: "Kimi Code", connect: "cli-login", reason: "live probe failed — ~/.kimi-code/config.toml names no host" }, { ...row("not_logged_in", 2), provider: "codex", label: "Codex", connect: "cli-login" }]), logins);
    const card = (name: string) => host.querySelector(`[data-provider="${name}"]`)?.textContent ?? "";
    expect(card("kimi")).toContain("What Kimi Code has left could not be read."); expect(card("kimi")).not.toMatch(/~\/|\.env|\.toml/);
    await click(button("Sign in")); await click(button("Close")); await act(async () => { exit(1); });
    expect(card("codex")).toContain("The sign-in to Codex didn't work."); expect(card("kimi")).not.toContain("didn't work");
    await click(button("Try again")); expect(opened).toHaveBeenCalledTimes(2); expect(card("codex")).toContain("Finish signing in in the window.");
    await act(async () => { exit(0); }); expect(card("codex")).not.toContain("didn't work");
  });
  it("opens the sign-in for Codex over the page and re-probes when it ends", async () => {
    const api = apiFor([row("connected")]);
    let exit: (code: number) => void = () => {};
    const logins = createMachineLogins({ open: async (_machine, _agent, _bytes, ended) => { exit = ended; return { sub: 1, leave: () => {}, stop: async () => {} }; }, check: async (_machine, _agent, ended) => ended === 0 });
    await mount(api, logins); await click(button("Add Account"));
    expect(host.querySelector('[role="dialog"]')?.textContent).toContain("Sign in to Codex on this Mac");
    expect(host.textContent).toContain("Finish signing in in the window."); expect(api.login).not.toHaveBeenCalled(); expect(api.status).toHaveBeenCalledTimes(1);
    await act(async () => { exit(0); });
    expect(host.querySelector('[role="dialog"]')).toBeNull(); expect(host.textContent).not.toContain("Finish signing in"); expect(api.status).toHaveBeenCalledTimes(2);
  });

  const raw = "no credential at ~/.claude/.credentials.json — run: claude auth login";
  const signedOut = (provider: string, label: string, reason = raw, state: ProviderState = "not_logged_in"): ProviderStatus => ({ ...row(state), provider, label, reason, connect: "cli-login" });
  const labels = (provider: string) => [...host.querySelectorAll(`[data-provider="${provider}"] button`)].map(b => b.textContent?.trim());
  it("says in words that a plan is signed out, with Sign in beside Refresh and nothing to remove", async () => {
    const kimi = "Kimi is signed out here (signed in on studio-mac; start a seat there: trantor up --machine studio-mac kimi; no token in ~/.kimi/x.json) — run: kimi login";
    await mount(apiFor([signedOut("claude", "Claude"), signedOut("codex", "Codex"), signedOut("kimi", "Kimi Code", kimi), signedOut("qwen", "Qwen"), signedOutAgy]), createMachineLogins({ open: async () => ({ sub: 1, leave: () => {}, stop: async () => {} }), check: async () => false }));
    for (const provider of ["claude", "codex", "kimi", "qwen", "agy"]) {
      const text = host.querySelector(`[data-provider="${provider}"]`)?.textContent ?? "";
      expect(text).toContain("Not signed in"); expect(text).not.toMatch(/run:|\.json/); expect(text).not.toContain("Remove");
      expect(labels(provider)).toContain("Sign in"); expect(labels(provider)).toContain("Refresh");
    }
    expect(host.querySelector('[data-provider="kimi"]')?.textContent).toContain("It is signed in on studio-mac.");
    await click(host.querySelector('[aria-label="Sign in to Claude"]'));
    expect(host.querySelector('[role="dialog"]')?.textContent).toContain("Sign in to Claude on this Mac"); expect(labels("claude")).not.toContain("Sign in");
    await click(button("Cancel sign-in"));
  });
  it("offers Sign in and Remove for a sign-in that ran out, and no Sign in for one that works or a key", async () => {
    await mount(apiFor([{ ...signedOut("claude", "Claude", "login token rejected (401) — run: claude auth login", "expired"), auth: row("connected").auth }, row("connected"), { ...row("not_logged_in"), provider: "zai", label: "GLM" }]));
    expect(labels("claude")).toEqual(expect.arrayContaining(["Sign in", "Remove login"])); expect(host.querySelector('[data-provider="claude"]')?.textContent).toContain("no longer accepted");
    expect(labels("codex")).not.toContain("Sign in"); expect(labels("zai")).not.toContain("Sign in"); expect(host.querySelector('[data-provider="zai"]')?.textContent).toContain("No key is saved on this Mac.");
  });

  it("re-probes only after the provider login pane exits", async () => {
    const status = signedOutAgy;
    const api = apiFor([status]);
    let finishLogin: (() => void) | undefined;
    api.login.mockImplementation(() => new Promise(resolve => { finishLogin = resolve; }));
    await mount(api);
    await click(button("Sign in"));
    expect(api.login).toHaveBeenCalledWith("agy", "drills");
    expect(api.status).toHaveBeenCalledTimes(1);
    await act(async () => { finishLogin?.(); await Promise.resolve(); });
    expect(api.status).toHaveBeenCalledTimes(2);
  });

  it("inline key section shows provider steps and verifies before saving", async () => {
    const status = { ...row("not_logged_in", 2), provider: "zai", label: "GLM" };
    const api = apiFor([status]);
    const order: string[] = [];
    api.verifyKey.mockImplementation(async () => { order.push("verify"); return status; });
    api.saveKey.mockImplementation(async () => { order.push("save"); });
    await mount(api);
    const section = host.querySelector('[data-provider="zai"]');
    expect(section?.textContent).toContain("Get the key from Z.ai console");
    expect(section?.querySelectorAll("ol li")).toHaveLength(3);
    const input = section?.querySelector<HTMLInputElement>('input[type="password"]');
    if (!input) throw new Error("key input missing");
    await typeInto(input, "candidate-key");
    await click(button("Verify and save"));
    expect(order).toEqual(["verify", "save"]);
    expect(api.verifyKey).toHaveBeenCalledWith("zai", "candidate-key");
    expect(api.saveKey).toHaveBeenCalledWith("zai", "candidate-key");
    expect(host.querySelector<HTMLInputElement>('input[type="password"]')?.value).toBe("");
  });

  it("uses the frozen pre-save provider_verify seam and decodes its status row", async () => {
    const status = { ...row("connected"), provider: "zai", label: "GLM" };
    const run = vi.fn(async () => JSON.stringify(status));

    await expect(providerVerify("zai", "candidate-key", run)).resolves.toEqual(status);
    expect(run).toHaveBeenCalledWith("provider_verify", { name: "zai", key: "candidate-key" });
  });

  it("Paste key refuses to save when the live verification fails", async () => {
    const status = { ...row("not_logged_in", 2), provider: "zai", label: "GLM" };
    const api = apiFor([status]);
    api.verifyKey.mockRejectedValue(new Error("provider rejected the key"));
    await mount(api);
    const input = host.querySelector<HTMLInputElement>('input[type="password"]');
    if (!input) throw new Error("key input missing");
    await typeInto(input, "bad-key");
    await click(button("Verify and save"));
    expect(api.saveKey).not.toHaveBeenCalled();
    expect(host.textContent).toContain("Nothing was saved");
  });

  it("Remove requires confirmation before changing the system provider", async () => {
    const status = row("connected");
    const api = apiFor([status]);
    await mount(api);
    await click(host.querySelector(`[aria-label="Remove ${status.label}"]`));
    const dialog = host.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain("quota profile");
    expect(dialog?.textContent).toContain("logs the CLI out");
    expect(dialog?.textContent).toContain("Log in restores both");
    expect(dialog?.textContent).toContain("The provider row stays here");
    expect(api.remove).not.toHaveBeenCalled();
    await click(button("Remove credential"));
    expect(api.remove).toHaveBeenCalledWith("codex");
    expect(host.querySelector('[role="dialog"]')).toBeNull();
  });
});
