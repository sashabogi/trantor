// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";

const storageAtImport = localStorage;

// Existing UI suites restore globals during cleanup; the next test must still get storage.
afterEach(() => { vi.unstubAllGlobals(); });

describe.sequential("shared happy-dom storage", () => {
  it("provides storage at import time and under Node 26", () => {
    expect(process.versions.node.split(".")[0]).toBe("26");
    storageAtImport.setItem("import", "ready");
    expect(storageAtImport.getItem("import")).toBe("ready");
    expect(localStorage.length).toBe(0);
    localStorage.setItem("previous-test", "value");
    expect(localStorage.getItem("previous-test")).toBe("value");
  });

  it("reinstalls empty storage after globals were restored", () => {
    expect(localStorage.getItem("previous-test")).toBeNull();
    localStorage.setItem("key", "value");
    expect(localStorage.length).toBe(1);
    expect(localStorage.key(0)).toBe("key");
    localStorage.removeItem("key");
    expect(localStorage.getItem("key")).toBeNull();
    localStorage.setItem("clear", "value");
    localStorage.clear();
    expect(localStorage.length).toBe(0);
  });
});
