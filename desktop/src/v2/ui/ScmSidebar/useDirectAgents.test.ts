// @vitest-environment happy-dom
// #18107: the hook parses exactly what the Rust command serializes. DirectAgents.fixture.json
// is the contract: the Rust shape test fails on drift; this one feeds the fixture through the
// IPC mock as the command's real return value — an object, not a JSON string.
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { directAgentsSnapshot } from "./useDirectAgents";

// vitest runs from the desktop package root, so the fixture resolves by package-relative path.
const fixture = JSON.parse(readFileSync("src/v2/ui/ScmSidebar/DirectAgents.fixture.json", "utf8"));

beforeEach(() => {
  mockIPC(() => fixture);
});
afterEach(() => {
  clearMocks();
});

it("returns the command's object shape, agents included", async () => {
  const snap = await directAgentsSnapshot();
  expect(snap.agents).toEqual(fixture.agents);
  expect(snap.agents[0].agent).toBe("codex");
  expect(snap.agents[0].pid).toBe(104);
});
