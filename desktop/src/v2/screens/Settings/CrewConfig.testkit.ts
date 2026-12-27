import { act } from "react";
import { expect } from "vitest";
import { createConfigApi, type ConfigEntry, type ConfigInvoke, type ConfigList, type ConfigValue } from "../../../shared/api/config";

export function configFixture() {
  const defaults = new Map<string, ConfigValue>(Object.entries({
    "history.enabled": true, "seatRetirement.idleHours": 2, "seatRetirement.keep.alpha": [], "seatRetirement.keep.beta": [],
    "projects.alpha.commitAuthor": null, "projects.beta.commitAuthor": null,
    resumeOnRestore: [], frozenProjects: [], paneRetireHours: 24, contextWarnFrac: 0.9, contextWindow: 0,
    autoHandoffPrompt: false, handoffPromptTimeout: 25, batonSpawn: true, batonClose: true, autoCloseOriginal: false, operatorNames: [],
  }));
  const values = new Map<string, ConfigValue>();
  const calls: string[][] = [];
  const failures = new Set<string>();
  const types = new Map<string, ConfigEntry["type"]>(Object.entries({
    "history.enabled": "boolean", "seatRetirement.idleHours": "number", "seatRetirement.keep.alpha": "string[]", "seatRetirement.keep.beta": "string[]",
    "projects.alpha.commitAuthor": "object", "projects.beta.commitAuthor": "object", resumeOnRestore: "string[]", frozenProjects: "string[]",
    paneRetireHours: "number", contextWarnFrac: "number", contextWindow: "number", autoHandoffPrompt: "boolean", handoffPromptTimeout: "number",
    batonSpawn: "boolean", batonClose: "boolean", autoCloseOriginal: "boolean", operatorNames: "string[]",
  } satisfies Record<string, ConfigEntry["type"]>));
  const entry = (key: string): ConfigEntry => ({ key, type: types.get(key)!, value: values.has(key) ? values.get(key)! : defaults.get(key)!, default: defaults.get(key)!, configured: values.has(key), doc: key });
  const list: ConfigList = {
    path: "/bus/config.json", settings: [], schema: [], seatEnvFiles: [{ name: "codex-12.env", path: "/bus/seat-env/codex-12.env" }],
    runnerLimits: [{ name: "TRANTOR_CARD_TOKEN_BUDGET", value: 1000000, default: 1000000, source: "default" },
      { name: "TRANTOR_TURN_MAX_MS", value: "1200000", default: 1200000, source: "process env" }],
  };
  const invoke: ConfigInvoke = async <T,>(command: string, args?: Parameters<ConfigInvoke>[1]) => {
    expect(command).toBe("config_command");
    // SAFETY: createConfigApi is the only caller and always sends its argv in args.args.
    const request = args as { args: string[] };
    expect(request.args.slice(0, 2)).toEqual(["--json", "--"]);
    const argv = request.args.slice(2); calls.push(argv);
    const [action, key, raw] = argv;
    if (failures.has(action)) throw new Error(`${action} unavailable`);
    let response;
    if (action === "list") response = list;
    else if (action === "probes") response = { project: key, path: `/bus/handoff-probes/${key}.json`, probes: [{ name: `${key} status`, command: "git status --short", timeoutMs: 5000 }] };
    else {
      expect(defaults.has(key)).toBe(true);
      if (action === "set") values.set(key, JSON.parse(raw));
      if (action === "unset") values.delete(key);
      response = entry(key);
    }
    // SAFETY: this fake implements invoke's JSON stdout transport; the wrapper parses these schema-shaped fixtures.
    return JSON.stringify(response) as T;
  };
  return { api: createConfigApi(invoke), calls, values, failures, list };
}
export function field(host: HTMLElement, label: string): HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement {
  const caption = [...host.querySelectorAll("label")].find(node => node.textContent?.replace(" (required)", "") === label);
  const id = caption?.getAttribute("for");
  const element = id ? host.querySelector(`#${CSS.escape(id)}`) : caption?.querySelector("input");
  if (!(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement)) throw new Error(`Missing field: ${label}`);
  return element;
}
export async function fill(host: HTMLElement, label: string, value: string) {
  const element = field(host, label);
  await act(async () => {
    const proto = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : element instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(element, value);
    element.dispatchEvent(new Event(element instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
  });
}
export async function click(host: HTMLElement, text: string) {
  const button = [...host.querySelectorAll("button")].find(node => node.textContent === text);
  if (!button) throw new Error(`Missing button: ${text}`);
  await act(async () => button.click());
}
export async function submit(host: HTMLElement, label: string) {
  const form = field(host, label).closest("form")!;
  await act(async () => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
}
