// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { SeatsPage } from "./SeatsPage";
import { configFixture, field, fill, click, submit } from "./CrewConfig.testkit";
import { filterSections } from "./sections";
// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
let root: Root;
let fixture: ReturnType<typeof configFixture>;
beforeEach(() => { host = document.createElement("div"); document.body.append(host); root = createRoot(host); fixture = configFixture(); });
afterEach(() => { act(() => root.unmount()); host.remove(); });
const render = (query = "", projects = ["alpha", "beta"]) => act(async () => root.render(<SeatsPage query={query} project="alpha" projects={projects} api={fixture.api} />));

it("reads, saves and resets idle retirement, including zero to disable", async () => {
  fixture.values.set("seatRetirement.idleHours", 6);
  await render(); expect(field(host, "Retire idle seats after (hours)").value).toBe("6");
  await fill(host, "Retire idle seats after (hours)", "0"); await submit(host, "Retire idle seats after (hours)");
  expect(fixture.calls).toContainEqual(["set", "seatRetirement.idleHours", "0"]);
  expect(host.textContent).toContain("saved.");
  await click(host, "Reset retire idle seats after (hours)");
  expect(fixture.calls).toContainEqual(["unset", "seatRetirement.idleHours"]);
  expect(field(host, "Retire idle seats after (hours)").value).toBe("2");
});

it("keeps seat lists and author writes scoped to the selected known project", async () => {
  fixture.values.set("seatRetirement.keep.alpha", ["codex-1"]);
  fixture.values.set("projects.alpha.commitAuthor", { name: "Alice", email: "alice@example.test" });
  await render();
  expect(field(host, "Keep these seats").value).toBe("codex-1");
  expect(field(host, "Author name").value).toBe("Alice");
  expect(field(host, "Author email").value).toBe("alice@example.test");
  await fill(host, "Seat settings project", "beta");
  expect(field(host, "Keep these seats").value).toBe("");
  await fill(host, "Keep these seats", "codex-12\nglm-1"); await submit(host, "Keep these seats");
  expect(fixture.calls).toContainEqual(["set", "seatRetirement.keep.beta", '["codex-12","glm-1"]']);
  await fill(host, "Author name", "Bob"); await fill(host, "Author email", "bob@example.test"); await submit(host, "Author name");
  expect(fixture.calls).toContainEqual(["set", "projects.beta.commitAuthor", '{"name":"Bob","email":"bob@example.test"}']);
  expect(fixture.values.get("projects.alpha.commitAuthor")).toEqual({ name: "Alice", email: "alice@example.test" });
  await click(host, "Reset commit author"); expect(field(host, "Author name").value).toBe("");
  expect(fixture.calls).toContainEqual(["unset", "projects.beta.commitAuthor"]);
  await fill(host, "Keep these seats", ""); await submit(host, "Keep these seats");
  expect(fixture.values.get("seatRetirement.keep.beta")).toEqual([]);
});

it("lists environment file names and machine runner limits without writable controls", async () => {
  await render("environment");
  expect(host.textContent).toContain("codex-12.env"); expect(host.textContent).toContain("/bus/seat-env/codex-12.env");
  expect(host.querySelector("input, textarea, select")).toBeNull();
  await render("token budget");
  expect(host.textContent).toContain("TRANTOR_CARD_TOKEN_BUDGET"); expect(host.textContent).toContain("1000000");
  expect(host.textContent).toContain("apply per machine"); expect(host.querySelector("input, textarea, select")).toBeNull();
  expect(fixture.calls).toContainEqual(["list"]);
});

it("preserves edits after a rejected write and can retry reads", async () => {
  fixture.failures.add("get"); await render("idle hours"); expect(host.textContent).toContain("get unavailable");
  fixture.failures.clear(); await click(host, "Retry retire idle seats after (hours)");
  await fill(host, "Retire idle seats after (hours)", "7"); fixture.failures.add("set");
  await submit(host, "Retire idle seats after (hours)"); expect(host.textContent).toContain("set unavailable");
  expect(field(host, "Retire idle seats after (hours)").value).toBe("7");
  expect(host.textContent).not.toContain("saved."); fixture.failures.clear(); await submit(host, "Retire idle seats after (hours)");
  expect(fixture.values.get("seatRetirement.idleHours")).toBe(7);
});

it("handles no known projects without fabricating a project key", async () => {
  await render("commit author", []);
  expect(host.textContent).toContain("No known projects");
  expect(fixture.calls.some(call => call[1]?.startsWith("projects."))).toBe(false);
});

it.each(["seatRetirement.idleHours", "seatRetirement.keep", "commit author", "env files", "token budget", "TRANTOR_TURN_MAX_MS"])("search finds Seats for %s", query => {
  expect(filterSections(query).map(section => section.id)).toContain("seats");
});
