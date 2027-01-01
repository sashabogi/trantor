import { describe, expect, it } from "vitest";
import type { MachinesHealthReport } from "../../shared/api/client";
import type { Machine } from "../machines/api";
import {
  BAR_MACHINE_NAME_MAX_PX,
  BAR_RENTED_PROJECT_MAX_PX,
  buildComputerEntries,
  cappedBarSignWidth,
  computerBarUrgency,
  machinesSummaryText,
  planBarMachineSigns,
  planWorkspaceMachinesLayout,
  rentedDisplay,
  SAMPLE_RENTED_MACHINE,
} from "./machinesViewModel";

const GiB = 2 ** 30;

describe("machinesViewModel (#19203)", () => {
  const now = 1_800_000_000_000;
  const beat = (machine: string, over: Partial<MachinesHealthReport["machines"][number]> = {}) => ({
    machine,
    cpuPct: 24,
    memUsed: 16 * GiB,
    memTotal: 32 * GiB,
    diskFree: 80 * GiB,
    diskTotal: 200 * GiB,
    ts: now,
    ...over,
  });

  it("merges two accounts on one computer into a single entry by SSH host or -agents suffix", () => {
    const report: MachinesHealthReport = {
      staleAfterMs: 90_000,
      machines: [
        beat("linuxbox", { cpuPct: 77, memUsed: 38 * GiB, memTotal: 64 * GiB, ts: now - 5_000 }),
        beat("linuxbox-agents", { cpuPct: 79, memUsed: 39 * GiB, memTotal: 64 * GiB, ts: now }),
        beat("studio-mac", { cpuPct: 21, memUsed: 20 * GiB, memTotal: 32 * GiB, ts: now }),
      ],
    };
    const entries = buildComputerEntries(report, [], now);
    expect(entries.map(e => e.shortName)).toEqual(["linuxbox", "studio-mac"]);
    expect(entries[0].aliases).toEqual(["linuxbox", "linuxbox-agents"]);
    expect(entries[0].loadPct).toBe(79);

    // Also merges distinct labels sharing the same SSH host via machineList.
    const machineList: Machine[] = [
      { label: "build-srv", name: "build-srv", ssh: "admin@10.20.30.40" },
      { label: "build-worker", name: "build-worker", ssh: "agents@10.20.30.40" },
    ];
    const bySsh = buildComputerEntries(
      { staleAfterMs: 90_000, machines: [beat("build-srv", { ts: now - 2_000 }), beat("build-worker", { ts: now })] },
      machineList,
      now,
    );
    expect(bySsh).toHaveLength(1);
    expect(bySsh[0].shortName).toBe("build-srv");
    expect(bySsh[0].aliases).toEqual(["build-srv", "build-worker"]);
  });

  it("classifies quiet, very busy, memory short, disk short, disk full and offline states with VoiceOver labels", () => {
    const report: MachinesHealthReport = {
      staleAfterMs: 90_000,
      machines: [
        beat("MacBook-Pro", { cpuPct: 180, memUsed: 25.6 * GiB, memTotal: 32 * GiB }),
        beat("linuxbox", { cpuPct: 77, memUsed: 37.8 * GiB, memTotal: 64 * GiB }),
        beat("mini", { cpuPct: 13, memUsed: 14.4 * GiB, memTotal: 16 * GiB }),
        beat("storage-low", { cpuPct: 15, memUsed: 8 * GiB, memTotal: 32 * GiB, diskFree: 20 * GiB, diskTotal: 200 * GiB }),
        beat("storage-full", { cpuPct: 15, memUsed: 8 * GiB, memTotal: 32 * GiB, diskFree: 8 * GiB, diskTotal: 200 * GiB }),
        beat("old-box", { cpuPct: 50, memUsed: 8 * GiB, memTotal: 32 * GiB, ts: now - 180_000 }),
      ],
    };
    const entries = buildComputerEntries(report, [], now);
    const byId = Object.fromEntries(entries.map(e => [e.id, e]));

    expect(byId["MacBook-Pro"].shortName).toBe("Mac");
    expect(byId["MacBook-Pro"].reason).toBe("very busy");
    expect(byId["MacBook-Pro"].showDisk).toBe(true);
    expect(byId["MacBook-Pro"].ariaLabel).toBe("Mac, very busy, load 180 percent, memory 80 percent, disk 40 percent free");
    expect(byId["MacBook-Pro"].barMetric).toBe("180%");

    expect(byId["linuxbox"].reason).toBeNull();
    expect(byId["linuxbox"].needsEye).toBe(false);
    expect(byId["linuxbox"].showDisk).toBe(true);
    expect(byId["linuxbox"].ariaLabel).toBe("linuxbox, load 77 percent, memory 59 percent, disk 40 percent free");

    expect(byId["mini"].reason).toBe("memory short");
    expect(byId["mini"].memAlert).toBe(true);
    expect(byId["mini"].barMetric).toBe("90% memory");
    expect(byId["mini"].ariaLabel).toBe("mini, memory short, load 13 percent, memory 90 percent, disk 40 percent free");

    expect(byId["storage-low"].reason).toBe("disk short");
    expect(byId["storage-low"].showDisk).toBe(true);
    expect(byId["storage-low"].barMetric).toBe("10% disk");
    expect(byId["storage-low"].ariaLabel).toContain("disk 10 percent free");

    expect(byId["storage-full"].reason).toBe("disk full");
    expect(byId["storage-full"].reasonTone).toBe("bad");
    expect(byId["storage-full"].showDisk).toBe(true);
    expect(byId["storage-full"].barMetric).toBe("4% disk");

    expect(byId["old-box"].reason).toBe("offline");
    expect(byId["old-box"].ariaLabel).toBe("old-box, offline");
    expect(byId["old-box"].showDisk).toBe(false);
  });

  it("gives every machine that reports disk a Disk row — ok, low, full — and none to a missing or away machine", () => {
    const entries = buildComputerEntries({
      staleAfterMs: 90_000,
      machines: [
        beat("storage-ok", { diskFree: 80 * GiB, diskTotal: 200 * GiB }),
        beat("storage-low", { diskFree: 20 * GiB, diskTotal: 200 * GiB }),
        beat("storage-full", { diskFree: 8 * GiB, diskTotal: 200 * GiB }),
        beat("no-storage", { diskFree: null, diskTotal: null }),
        beat("away-box", { ts: now - 180_000 }),
      ],
    }, [], now);
    const byId = Object.fromEntries(entries.map(e => [e.id, e]));

    expect(byId["storage-ok"].showDisk).toBe(true);
    expect(byId["storage-ok"].disk?.level).toBe("ok");
    expect(byId["storage-ok"].reason).toBeNull();
    expect(byId["storage-ok"].ariaLabel).toContain("disk 40 percent free");
    expect(byId["storage-low"].showDisk).toBe(true);
    expect(byId["storage-low"].disk?.level).toBe("low");
    expect(byId["storage-low"].reason).toBe("disk short");
    expect(byId["storage-full"].showDisk).toBe(true);
    expect(byId["storage-full"].disk?.level).toBe("full");
    expect(byId["storage-full"].reason).toBe("disk full");
    expect(byId["no-storage"].showDisk).toBe(false);
    expect(byId["no-storage"].ariaLabel).not.toContain("disk");
    expect(byId["away-box"].showDisk).toBe(false);
    expect(byId["away-box"].ariaLabel).toBe("away-box, offline");

    // The block height counts DISK_ROW_EXTRA_PX for each row: 36 header + 12 padding + 5×54 rows
    // + 3×16 disk rows = 366px, so a 700px panel (350px budget) folds all-quiet rows, an 800px does not.
    expect(planWorkspaceMachinesLayout(entries, 0, 700).compact).toBe(true);
    expect(planWorkspaceMachinesLayout(entries, 0, 700).quietCount).toBe(2);
    expect(planWorkspaceMachinesLayout(entries, 0, 700).shownComputers.map(c => c.id)).toEqual(["storage-low", "storage-full", "away-box"]);
    expect(planWorkspaceMachinesLayout(entries, 0, 800).compact).toBe(false);
  });

  it("shows memory from pressure when a Mac sends it, the raw page counts only as fallback", () => {
    const entries = buildComputerEntries({
      staleAfterMs: 90_000,
      machines: [
        // The card's Mac mini: total minus free pages says 99%, macOS pressure says 14%.
        beat("mac-mini", { memUsed: 31.7 * GiB, memTotal: 32 * GiB, memPressurePct: 14 }),
        // An old Mac CLI sends 100 as a placeholder: that is not a measurement.
        beat("mac-old", { memUsed: 31.7 * GiB, memTotal: 32 * GiB, memPressurePct: 100 }),
        beat("linuxbox", { memUsed: 8 * GiB, memTotal: 64 * GiB }),
      ],
    }, [], now);
    const byId = Object.fromEntries(entries.map(e => [e.id, e]));

    expect(byId["mac-mini"].memPct).toBe(14);
    expect(byId["mac-mini"].memAlert).toBe(false);
    expect(byId["mac-mini"].ariaLabel).toContain("memory 14 percent");
    expect(byId["mac-old"].memPct).toBe(99);
    expect(byId["linuxbox"].memPct).toBe(13);
  });

  it("formats rented machine display and folds quiet computers when panel height is tight", () => {
    const rented = rentedDisplay(SAMPLE_RENTED_MACHINE);
    expect(rented.title).toBe("Rented L40S");
    expect(rented.minutesText).toBe("12 min");
    expect(rented.spentText).toBe("$0.22 so far");
    expect(rented.todayText).toBe("Today $0.22 of $5");
    expect(rented.fillPct).toBeCloseTo(4.4, 1);
    expect(machinesSummaryText(4, 1)).toBe("4 and 1 rented");
    expect(machinesSummaryText(4, 0)).toBe("4");

    const five = buildComputerEntries({
      staleAfterMs: 90_000,
      machines: [
        beat("MacBook-Pro", { cpuPct: 180, memUsed: 25 * GiB, memTotal: 32 * GiB }),
        beat("linuxbox", { cpuPct: 40, memUsed: 20 * GiB, memTotal: 64 * GiB }),
        beat("studio-two", { cpuPct: 21, memUsed: 20 * GiB, memTotal: 32 * GiB }),
        beat("mini", { cpuPct: 13, memUsed: 14.4 * GiB, memTotal: 16 * GiB }),
        beat("spare-box", { cpuPct: 10, memUsed: 4 * GiB, memTotal: 32 * GiB }),
      ],
    }, [], now);

    // At 600px panel height, half is 300px: 5 computers + 1 rented exceeds 300px, so quiet ones fold.
    const compact = planWorkspaceMachinesLayout(five, 1, 600);
    expect(compact.compact).toBe(true);
    expect(compact.shownComputers.map(c => c.shortName)).toEqual(["Mac", "mini"]);
    expect(compact.quietCount).toBe(3);

    // At 1000px panel height, half is 500px: all 5 computers (each with its Disk row) + 1 rented fit without folding.
    const roomy = planWorkspaceMachinesLayout(five, 1, 1000);
    expect(roomy.compact).toBe(false);
    expect(roomy.shownComputers).toHaveLength(5);
    expect(roomy.quietCount).toBe(0);
  });

  it("plans bottom-bar signs whole when wide and shrinks quiet then least-urgent attention signs to dots when tight", () => {
    const entries = buildComputerEntries({
      staleAfterMs: 90_000,
      machines: [
        beat("MacBook-Pro", { cpuPct: 180, memUsed: 25.6 * GiB, memTotal: 32 * GiB }),
        beat("linuxbox", { cpuPct: 77, memUsed: 37.8 * GiB, memTotal: 64 * GiB }),
        beat("studio-two", { cpuPct: 21, memUsed: 20.5 * GiB, memTotal: 32 * GiB }),
        beat("mini", { cpuPct: 13, memUsed: 14.4 * GiB, memTotal: 16 * GiB }),
      ],
    }, [], now);

    const rented = [{ id: SAMPLE_RENTED_MACHINE.id, wideWidth: 200, dotWidth: 14 }];
    const widths = new Map<string, readonly [number, number]>([
      ["MacBook-Pro", [105, 73]],
      ["linuxbox", [84, 52]],
      ["studio-two", [102, 70]],
      ["mini", [146, 114]],
    ]);
    const computers = entries.map(e => {
      const [wideWidth, compactWidth] = widths.get(e.id) ?? [90, 60];
      return {
        id: e.id,
        needsEye: e.needsEye,
        urgency: computerBarUrgency(e),
        wideWidth,
        compactWidth,
        dotWidth: 14,
      };
    });

    // Wide budget (1700px window): every sign stays wide with two short load/memory lines.
    const wide = planBarMachineSigns({ rented, computers, budgetPx: 720 });
    expect(wide.compactGap).toBe(false);
    expect(wide.rentedModes[SAMPLE_RENTED_MACHINE.id]).toBe("wide");
    expect(wide.computerModes).toEqual({
      "MacBook-Pro": "wide",
      "linuxbox": "wide",
      "studio-two": "wide",
      "mini": "wide",
    });

    // Medium budget: quiet signs shrink to dots; both attention signs fit whole in compact form.
    const medium = planBarMachineSigns({ rented, computers, budgetPx: 460 });
    expect(medium.compactGap).toBe(true);
    expect(medium.computerModes).toEqual({
      "MacBook-Pro": "compact",
      "linuxbox": "dot",
      "studio-two": "dot",
      "mini": "compact",
    });

    // Tight budget (e.g. narrow bar where "mini 90% memory" would otherwise clip): mini shrinks to its dot.
    const tight = planBarMachineSigns({ rented, computers, budgetPx: 360 });
    expect(tight.computerModes).toEqual({
      "MacBook-Pro": "compact",
      "linuxbox": "dot",
      "studio-two": "dot",
      "mini": "dot",
    });
    expect(tight.rentedModes[SAMPLE_RENTED_MACHINE.id]).toBe("wide");

    // Ultra-tight budget: Mac shrinks next, then rented shrinks to its blue dot so nothing ever clips.
    const veryTight = planBarMachineSigns({ rented, computers, budgetPx: 290 });
    expect(veryTight.computerModes["MacBook-Pro"]).toBe("dot");
    expect(veryTight.rentedModes[SAMPLE_RENTED_MACHINE.id]).toBe("wide");

    const tiny = planBarMachineSigns({ rented, computers, budgetPx: 100 });
    expect(tiny.rentedModes[SAMPLE_RENTED_MACHINE.id]).toBe("dot");
  });

  it("caps measured widths of truncated bar signs so long names fit in the planner budget", () => {
    // Untruncated 70-char machine name (440px) inside a 532px wide button is capped to BAR_MACHINE_NAME_MAX_PX.
    expect(cappedBarSignWidth(532, 440, BAR_MACHINE_NAME_MAX_PX)).toBe(232);
    // Already-clamped browser measurement (textWidth <= maxTextPx) is kept verbatim.
    expect(cappedBarSignWidth(232, 140, BAR_MACHINE_NAME_MAX_PX)).toBe(232);
    expect(cappedBarSignWidth(84, 50, BAR_MACHINE_NAME_MAX_PX)).toBe(84);
    expect(cappedBarSignWidth(0, 440, BAR_MACHINE_NAME_MAX_PX)).toBe(0);
    // Rented sign with long project name (420px) inside a 590px button is capped to BAR_RENTED_PROJECT_MAX_PX.
    expect(cappedBarSignWidth(590, 420, BAR_RENTED_PROJECT_MAX_PX)).toBe(290);

    // Using the shortened compact width (200px) lets a long-name busy sign stay expanded at 1100px budget (440px),
    // alongside a rented pill and quiet dots, instead of collapsing to a dot.
    const plan = planBarMachineSigns({
      rented: [{ id: SAMPLE_RENTED_MACHINE.id, wideWidth: 195, dotWidth: 14 }],
      computers: [
        { id: "very-long-machine", needsEye: true, urgency: 2, wideWidth: 232, compactWidth: 200, dotWidth: 14 },
        { id: "quiet-a", needsEye: false, urgency: -1, wideWidth: 84, compactWidth: 52, dotWidth: 14 },
        { id: "quiet-b", needsEye: false, urgency: -1, wideWidth: 92, compactWidth: 60, dotWidth: 14 },
      ],
      budgetPx: 445,
    });
    expect(plan.rentedModes[SAMPLE_RENTED_MACHINE.id]).toBe("wide");
    expect(plan.computerModes["very-long-machine"]).toBe("compact");
    expect(plan.computerModes["quiet-a"]).toBe("dot");
    expect(plan.computerModes["quiet-b"]).toBe("dot");
  });
});
