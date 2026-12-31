import { expect, it } from "vitest";
import type { CapacityMachine } from "../../shared/api/capacity";
import { leftoversLine, machineStates, memoryLine, reportLine, workingLine } from "./machineState";

const GiB = 1024 ** 3;
const NOW = 1_800_000_000_000;
const row = (over: Partial<CapacityMachine> = {}): CapacityMachine => ({ machine: "buildbox", cpuPct: 40, memUsed: 35 * GiB, memTotal: 63 * GiB, ts: NOW - 20_000, stale: false, seatsOnline: 2, ...over });
const guardian = { mode: "enforcing" as const, leftovers: 3, leftoverBytes: 1.5 * GiB, stopped24h: 5, named: ["node ×2 (1.4 GiB, demo seat)", "tsserver ×1 (0.1 GiB, demo seat)"] };

it("lists every added machine and this one, also without a report", () => {
  const added = [{ label: "buildbox", name: "Build server", ssh: "b" }, { label: "studio", name: "Studio", ssh: "s" }];
  const states = machineStates(added, "Laptop", [row(), row({ machine: "laptop" }), row({ machine: "someone-else" }), row({ machine: "gone", ts: NOW - 25 * 3_600_000 }), row({ machine: "never", ts: null })], NOW);
  expect(states.map(state => [state.label, state.name, state.here, !!state.report])).toEqual([
    ["Laptop", "This machine", true, true], ["buildbox", "Build server", false, true], ["studio", "Studio", false, false], ["someone-else", "someone-else", false, true],
  ]);
});
it("puts memory and seats in one short line each", () => {
  expect(memoryLine(row())).toBe("35 of 63 GB");
  expect(memoryLine(row({ memUsed: null, memTotal: null }))).toBe("not reported");
  expect(workingLine(row())).toBe("2 agents working");
  expect(workingLine(row({ seatsOnline: 1 }))).toBe("1 agent working");
  expect(workingLine(undefined)).toBe("0 agents working");
});
it.each([
  [guardian, "3 processes using 1.5 GB: node ×2 (1.4 GB, demo seat); tsserver ×1 (0.1 GB, demo seat). 5 stopped in the last day."],
  [{ ...guardian, leftovers: 1, leftoverBytes: 200 * 1024 ** 2, named: undefined, stopped24h: 0 }, "1 process using 200 MB. None stopped in the last day."],
  [{ ...guardian, leftovers: 0, leftoverBytes: 0, named: undefined }, "none. 5 stopped in the last day."],
  [{ ...guardian, mode: "dry-run" as const, stopped24h: 0, named: undefined }, "3 processes using 1.5 GB. Only reported, nothing is stopped."],
  [{ mode: "off" as const }, "not watched"],
  [{ ...guardian, mode: "stale" as const }, "not watched"],
  [null, "not watched"],
  [undefined, "not watched"],
])("says what is left over: %o", (value, line) => {
  expect(leftoversLine(row({ guardian: value }))).toBe(line);
});
it("says how long a machine has been silent", () => {
  expect(reportLine(row(), NOW)).toBe("");
  expect(reportLine(row({ ts: NOW - 12 * 60_000, stale: true }), NOW)).toBe("No report for 12 min. These are the last known numbers.");
  expect(reportLine(row({ ts: null, stale: true }), NOW)).toBe("No health report from this machine.");
  expect(reportLine(undefined, NOW)).toBe("No health report from this machine.");
});
