import { describe, expect, it } from "vitest";
import { agoText, blockedLine, machineFacts, missingBox, needs, projectsPart, sizeText, standing, testAgent, testProjects, type MachineShow } from "./pageModel";

const show = (over: Partial<MachineShow> = {}): MachineShow => ({
  label: "studio-mac", name: "Studio", ssh: "worker@studio", answering: true, checkedAt: 0, os: "macOS", memory: 32 * 1024 ** 3,
  trantor: { version: "1.0.0", local: "1.0.0" }, projects: [], heartbeat: "ok", missing: [], ready: true,
  agents: [{ id: "claude", installed: true, signedIn: null }, { id: "codex", installed: true, signedIn: true }, { id: "kimi", installed: false, signedIn: null }], ...over,
});

describe("what is left on a machine", () => {
  it("asks for the project first when there is none, since adding it also starts the heartbeat", () => {
    expect(needs(show({ missing: ["project", "heartbeat"] }))).toEqual(["project"]);
  });
  it("puts setup before the rest and counts them", () => {
    const box = missingBox(show({ missing: ["project", "signin", "tools"] }));
    expect(box?.title).toBe("Three things are left: finish setup, add a project and sign in an agent");
    expect(box?.action).toBe("setup");
  });
  it("names a heartbeat that stopped on a machine with projects as setup", () => {
    expect(missingBox(show({ missing: ["heartbeat"] }))?.title).toBe("One thing is left: finish setup");
    expect(blockedLine(show({ missing: ["heartbeat"] }))).toBe("Agents can't start here until setup is finished.");
  });
  it("says nothing is left on a ready machine", () => { expect(missingBox(show())).toBeNull(); });
});

describe("plain words", () => {
  it("states each standing", () => {
    expect(standing(show(), false)).toBe("ready");
    expect(standing(show({ ready: false }), false)).toBe("not-ready");
    expect(standing(show({ answering: false }), false)).toBe("silent");
    expect(standing(show({ answering: false }), true)).toBe("busy");
    expect(standing(undefined, false)).toBeNull();
  });
  it("does not count a missing project but keeps one it could not check", () => {
    const mixed = show({ projects: [{ project: "a", present: true }, { project: "b", present: false }, { project: "c", present: null }] });
    expect(projectsPart(mixed)).toBe("2 projects");
    expect(testProjects(mixed)).toEqual(["a", "c"]);
  });
  it("tests with a signed-in agent before an unconfirmed one", () => {
    expect(testAgent(show())).toBe("codex");
    expect(testAgent(show({ agents: [{ id: "claude", installed: true, signedIn: null }] }))).toBe("claude");
    expect(testAgent(show({ agents: [{ id: "claude", installed: true, signedIn: false }] }))).toBeUndefined();
  });
  it("writes sizes, times and facts", () => {
    expect([sizeText(1024), sizeText(38 * 1024 ** 2), sizeText(1.2 * 1024 ** 3)]).toEqual(["1 MB", "38 MB", "1.2 GB"]);
    const now = 10 * 86_400_000;
    expect([agoText(now - 20_000, now), agoText(now - 70_000, now), agoText(now - 2 * 3_600_000, now), agoText(now - 3 * 86_400_000, now), agoText(null, now)])
      .toEqual(["just now", "a minute ago", "2 hours ago", "3 days ago", ""]);
    expect(machineFacts(show())).toBe("macOS, 32 GB.");
    expect(machineFacts(show({ os: null, memory: null }))).toBe("");
  });
});
