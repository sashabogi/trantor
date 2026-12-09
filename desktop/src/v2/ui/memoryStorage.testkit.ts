import { vi } from "vitest";

// Node 26 ships an inert global localStorage that shadows happy-dom's, so tests that touch
// storage install this Map-backed Storage instead. Pair with vi.unstubAllGlobals() in afterEach.
export function stubMemoryStorage(): Storage {
  const values = new Map<string, string>();
  const storage: Storage = {
    get length() { return values.size; },
    clear: () => values.clear(),
    getItem: key => values.get(key) ?? null,
    key: index => [...values.keys()][index] ?? null,
    removeItem: key => { values.delete(key); },
    setItem: (key, value) => { values.set(key, String(value)); },
  };
  vi.stubGlobal("localStorage", storage);
  return storage;
}
