// #14618: desired column sizes live per project and layout, and the old global widths migrate once without clobbering.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LEGACY_KEYS, readSizes, sizeKey } from "./layoutState";
import { readReviewTarget, readSessionFace, REMEMBER_PROJECT_KEY, reviewTargetKey, sessionFaceKey } from "./chatColumnState";

let mem: Map<string, string>;
beforeEach(() => {
  mem = new Map();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v); },
    removeItem: (k: string) => { mem.delete(k); }, clear: () => mem.clear(), key: () => null, length: 0,
  });
});
afterEach(() => { vi.unstubAllGlobals(); });

describe("session restore", () => {
  it("defaults to orchestrator Chat and the current Changes review without writing", () => {
    expect(readSessionFace("trantor")).toBe("chat");
    expect(readReviewTarget("trantor")).toBeNull();
    expect(mem.size).toBe(0);
  });

  it("keeps faces and reviewed files or commits in versioned per-project keys", () => {
    mem.set(sessionFaceKey("trantor"), "terminal");
    mem.set(sessionFaceKey("scribe"), "chat");
    mem.set(reviewTargetKey("trantor"), JSON.stringify({ kind: "diff", scope: "kimi-15", path: "src/a.ts" }));
    mem.set(reviewTargetKey("scribe"), JSON.stringify({ kind: "commit", scope: null, sha: "abc1234", path: "README.md" }));
    expect(sessionFaceKey("trantor")).toBe("trantor.v2.session.v1.trantor.face");
    expect(readSessionFace("trantor")).toBe("terminal");
    expect(readSessionFace("scribe")).toBe("chat");
    expect(readReviewTarget("trantor")).toEqual({ kind: "diff", scope: "kimi-15", path: "src/a.ts" });
    expect(readReviewTarget("scribe")).toEqual({ kind: "commit", scope: null, sha: "abc1234", path: "README.md" });
  });

  it("ignores malformed or incomplete stored reviews", () => {
    mem.set(reviewTargetKey("trantor"), "not json");
    expect(readReviewTarget("trantor")).toBeNull();
    mem.set(reviewTargetKey("trantor"), JSON.stringify({ kind: "diff", scope: "kimi-15" }));
    expect(readReviewTarget("trantor")).toBeNull();
    mem.set(reviewTargetKey("trantor"), JSON.stringify({ kind: "commit", scope: "kimi-15", sha: 42 }));
    expect(readReviewTarget("trantor")).toBeNull();
  });

  it("memory off restores the defaults without deleting the saved choices", () => {
    mem.set(sessionFaceKey("trantor"), "terminal");
    mem.set(reviewTargetKey("trantor"), JSON.stringify({ kind: "diff", scope: null, path: "src/a.ts" }));
    mem.set(REMEMBER_PROJECT_KEY, "false");
    expect(readSessionFace("trantor")).toBe("chat");
    expect(readReviewTarget("trantor")).toBeNull();
    expect(mem.has(sessionFaceKey("trantor"))).toBe(true);
    expect(mem.has(reviewTargetKey("trantor"))).toBe(true);
  });
});

describe("readSizes", () => {
  it("is versioned and keyed by layout, project and column", () => {
    expect(sizeKey("developer", "trantor", "left")).toBe("trantor.v2.layout.v1.developer.trantor.left");
  });

  it("returns the defaults when nothing was ever saved, and writes nothing", () => {
    expect(readSizes("trantor", "orchestrator")).toEqual({ left: 240, chat: 340, bottom: 220 });
    expect(mem.size).toBe(0);
  });

  it("keeps each project and layout apart", () => {
    mem.set(sizeKey("developer", "trantor", "chat"), "420");
    mem.set(sizeKey("orchestrator", "scribe", "left"), "300");
    expect(readSizes("trantor", "developer")).toEqual({ left: 240, chat: 420, bottom: 220 });
    expect(readSizes("trantor", "orchestrator")).toEqual({ left: 240, chat: 340, bottom: 220 });
    expect(readSizes("scribe", "orchestrator")).toEqual({ left: 300, chat: 340, bottom: 220 });
  });

  it("seeds a never-saved size from the old global key and stores it under the new key", () => {
    mem.set(LEGACY_KEYS.left, "260");
    mem.set(LEGACY_KEYS.chat, "400");
    expect(readSizes("trantor", "developer")).toEqual({ left: 260, chat: 400, bottom: 220 });
    expect(mem.get(sizeKey("developer", "trantor", "left"))).toBe("260");
    expect(mem.get(sizeKey("developer", "trantor", "chat"))).toBe("400");
    mem.set(LEGACY_KEYS.chat, "500");
    expect(readSizes("trantor", "developer").chat).toBe(400);
  });

  it("never lets the old key overwrite a size already saved for the project", () => {
    mem.set(sizeKey("orchestrator", "trantor", "chat"), "360");
    mem.set(LEGACY_KEYS.chat, "500");
    expect(readSizes("trantor", "orchestrator").chat).toBe(360);
    expect(mem.get(sizeKey("orchestrator", "trantor", "chat"))).toBe("360");
  });

  it("ignores junk and sizes under a column's minimum", () => {
    mem.set(sizeKey("orchestrator", "trantor", "chat"), "wide");
    mem.set(sizeKey("orchestrator", "trantor", "left"), "90");
    mem.set(LEGACY_KEYS.left, "100");
    expect(readSizes("trantor", "orchestrator")).toEqual({ left: 240, chat: 340, bottom: 220 });
  });

  it("survives blocked storage", () => {
    vi.stubGlobal("localStorage", { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); } });
    expect(readSizes("trantor", "developer")).toEqual({ left: 240, chat: 340, bottom: 220 });
  });
});
