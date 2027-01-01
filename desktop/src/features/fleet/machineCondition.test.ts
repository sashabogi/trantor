import { expect, it } from "vitest";
import { machineDisk, machineMemoryPct, machinesOfToday, machineState, type MachineNumbers } from "./machineCondition";

const GiB = 2 ** 30;
const NOW = 1_800_000_000_000;
const machine = (over: Partial<MachineNumbers> = {}): MachineNumbers =>
  ({ cpuPct: 20, memUsed: 10 * GiB, memTotal: 64 * GiB, diskFree: 500 * GiB, diskTotal: 1000 * GiB, ts: NOW - 20_000, ...over });

it.each([
  [150, "ok", "150 GB free, 15%"],
  [149.9, "low", "149 GB free, 14%"],
  [70, "low", "70 GB free, 7%"],
  [69.9, "full", "69 GB free, 6%"],
  [4.25, "full", "4.3 GB free, 0%"],
])("reads %s GB free of 1000 as %s", (free, level, text) => {
  expect(machineDisk({ diskFree: free * GiB, diskTotal: 1000 * GiB })).toMatchObject({ level, text });
});
it("invents no disk when the hub or the machine says nothing", () => {
  expect(machineDisk({})).toBeNull();
  expect(machineDisk({ diskFree: null, diskTotal: null })).toBeNull();
  expect(machineDisk({ diskFree: 5, diskTotal: 0 })).toBeNull();
});
it("shows memory from pressure when the machine measured it, else the raw page counts", () => {
  // The Mac in the card: pages say 99% used, pressure says 14%.
  expect(machineMemoryPct({ memUsed: 31.7 * GiB, memTotal: 32 * GiB, memPressurePct: 14 })).toBe(14);
  expect(machineMemoryPct({ memUsed: 10 * GiB, memTotal: 64 * GiB })).toBe(16);
  expect(machineMemoryPct({ memUsed: 60 * GiB, memTotal: 64 * GiB, memPressurePct: null })).toBe(94);
  // 100 is the old Mac CLI's placeholder, not a measurement: fall back to the page counts.
  expect(machineMemoryPct({ memUsed: 10 * GiB, memTotal: 64 * GiB, memPressurePct: 100 })).toBe(16);
  expect(machineMemoryPct({ memUsed: null, memTotal: null, memPressurePct: 100 })).toBeNull();
  expect(machineMemoryPct({ memUsed: null, memTotal: null })).toBeNull();
});
it.each([
  ["free", {}],
  ["free", { diskFree: 100 * GiB }],
  ["busy", { cpuPct: 101 }],
  ["busy", { memUsed: 60 * GiB }],
  ["busy", { memUsed: 63 * GiB, memPressurePct: 100 }],
  ["full", { memPressurePct: 96 }],
  ["full", { diskFree: 60 * GiB }],
  ["away", { diskFree: 60 * GiB, ts: NOW - 120_000 }],
  ["away", { ts: null }],
] as const)("is %s with %o", (word, over) => {
  expect(machineState(machine(over), 90_000, NOW)).toBe(word);
});
it("takes the hub's word over the numbers, but not a word it doesn't know or one from a machine gone silent", () => {
  expect(machineState(machine({ state: "full" }), 90_000, NOW)).toBe("full");
  expect(machineState(machine({ state: "free", cpuPct: 400 }), 90_000, NOW)).toBe("free");
  expect(machineState(machine({ state: "refused" }), 90_000, NOW)).toBe("free");
  expect(machineState(machine({ state: "free", ts: NOW - 120_000 }), 90_000, NOW)).toBe("away");
});
it("drops a machine without a heartbeat for a day", () => {
  const row = (name: string, age: number) => ({ machine: name, cpuPct: 1, memUsed: 1, memTotal: 2, ts: NOW - age });
  const report = { staleAfterMs: 90_000, machines: [row("here", 0), row("away", 23 * 3_600_000), row("gone", 25 * 3_600_000)] };
  expect(machinesOfToday(report, NOW).map(m => m.machine)).toEqual(["here", "away"]);
  expect(machinesOfToday(null, NOW)).toEqual([]);
});
