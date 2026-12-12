import { describe, expect, it } from "vitest";
import { createConfigApi, type ConfigInvoke } from "./config";

describe("config CLI wrapper", () => {
  it("passes structured arguments and JSON values through the scoped command", async () => {
    const calls: { command: string; args: Parameters<ConfigInvoke>[1] }[] = [];
    const run: ConfigInvoke = async <T,>(command: string, args?: Parameters<ConfigInvoke>[1]) => {
      calls.push({ command, args });
      // SAFETY: invoke returns a JSON string; this fake implements that transport contract for each generic call.
      return JSON.stringify({ key: "publishUsage", value: false, configured: true }) as T;
    };
    const api = createConfigApi(run);
    expect((await api.configGet("publishUsage")).value).toBe(false);
    await api.configSet("projects.my.project.commitAuthor", { name: "Alice ' Example", email: "alice@example.test" });
    await api.configSet("publishUsage", false);
    await api.configUnset("publishUsage");
    await api.configList();
    await api.configProbes("my.project");
    await api.denyList();
    await api.denyList(true);
    await api.denyAdd("--help");
    await api.denyRemove("stable-id");
    expect(calls).toEqual([
      ["get", "publishUsage"],
      ["set", "projects.my.project.commitAuthor", JSON.stringify({ name: "Alice ' Example", email: "alice@example.test" })],
      ["set", "publishUsage", "false"], ["unset", "publishUsage"], ["list"], ["probes", "my.project"],
      ["deny", "list"], ["deny", "list", "--reveal"], ["deny", "add", "--help"], ["deny", "remove", "stable-id"],
    ].map(args => ({ command: "config_command", args: { args: ["--json", "--", ...args] } })));
  });

  it("preserves CLI error messages and rejects malformed JSON", async () => {
    const fail: ConfigInvoke = async () => { throw new Error("Invalid value for lowQuotaPct"); };
    await expect(createConfigApi(fail).configSet("lowQuotaPct", 101)).rejects.toThrow("Invalid value for lowQuotaPct");
    const malformed: ConfigInvoke = async <T,>() => {
      // SAFETY: simulate a broken JSON stdout string from invoke, not a parsed domain result.
      return "broken" as T;
    };
    await expect(createConfigApi(malformed).configList()).rejects.toThrow();
  });

  it("returns list, deny and probe records without fabricating values", async () => {
    const answers = [
      { path: "/bus/config.json", settings: [], schema: [], seatEnvFiles: [], runnerLimits: [] },
      { path: "/bus/leak-deny.txt", count: 1, entries: [{ id: "id", masked: "s*** (6 chars)" }] },
      { project: "demo", path: "/bus/handoff-probes/demo.json", probes: [{ name: "status", command: "true", timeoutMs: 5000 }] },
    ];
    let index = 0;
    const run: ConfigInvoke = async <T,>() => {
      // SAFETY: transport is JSON stdout; each queued fixture matches its public method's response.
      return JSON.stringify(answers[index++]) as T;
    };
    const api = createConfigApi(run);
    expect(await api.configList()).toEqual(answers[0]);
    expect(await api.denyList()).toEqual(answers[1]);
    expect(await api.configProbes("demo")).toEqual(answers[2]);
  });
});
