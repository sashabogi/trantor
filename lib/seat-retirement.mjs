import { readFileSync, writeFileSync, renameSync, statSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseRow } from "../bin/crew/state.mjs";

export function seatRetirementPolicy(config = {}, project = "") {
  const setting = config.seatRetirement || {};
  const hours = Number(setting.idleHours ?? 2);
  return { idleMs: Number.isFinite(hours) && hours > 0 ? hours * 3600000 : 0,
    keep: Array.isArray(setting.keep?.[project]) ? setting.keep[project] : [] };
}

export function seatRetirementReason({ persona, now, lastTurnAt, park, owed, turning, cards, policy }) {
  if (policy.keep.includes(persona)) return "";
  if (owed || turning || !Array.isArray(cards)) return "";
  if (cards.some(card => !["done", "cancelled", "canceled"].includes(card.status))) return "";
  if (park?.reason === "exhausted") {
    const reset = Number(park.until);
    if (!reset || reset === Number.MAX_SAFE_INTEGER) return "exhausted with no known reset";
    return now >= reset ? "exhausted past its reset" : "";
  }
  if (park) return "";
  return policy.idleMs && now - lastTurnAt >= policy.idleMs ? `idle for ${policy.idleMs / 3600000}h without work` : "";
}

export function seatRetirementDescription(policy) {
  return `Seat retirement: idle ${policy.idleMs ? `${policy.idleMs / 3600000}h` : "disabled"}; exhausted after reset (or no reset); owed work and open gates held; keep: ${policy.keep.join(", ") || "none"}`;
}

// Only remove local seat rows; workspace and orchestrator rows belong to their own lifecycle.
export function pruneDeadSeatRows({ path, project, commands, now = Date.now(), graceMs = 300000, removePersona = "" }) {
  let source;
  try {
    if (!removePersona && now - statSync(path).mtimeMs < graceMs) return [];
    source = readFileSync(path, "utf8");
  } catch (error) { if (error.code === "ENOENT") return []; throw error; }
  const removed = [];
  const kept = source.split("\n").filter(line => {
    if (!line) return false;
    const row = parseRow(line);
    if (row.project !== project || !["herdr", "cmux", "win", "tmux"].includes(row.kind)) return true;
    let label = row.persona;
    if (!removePersona) {
      try {
        label = JSON.parse(readFileSync(join(dirname(path), "seats", `${project}-${row.persona}.runner.json`), "utf8")).label || label;
      } catch (error) { if (error.code !== "ENOENT") return true; }
    }
    const dead = removePersona ? row.persona === removePersona
      : !commands.some(command => command.includes("crew-runner.mjs ") &&
        (command.includes(`crew-runner.mjs ${label} `) || command.includes(`--persona ${row.persona}`)));
    if (!dead) return true;
    removed.push(row);
    return false;
  });
  if (removed.length) {
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, kept.length ? `${kept.join("\n")}\n` : "");
    renameSync(tmp, path);
  }
  return removed;
}

export async function retireIdleSeat({ bus, project, persona, session, reason, sid, now, attemptId, post, stopContainers }) {
  const path = join(bus, `retired-${persona}-${project}.json`);
  let previous = null;
  try { previous = JSON.parse(readFileSync(path, "utf8")); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  const record = { project, persona, session, reason, sid, ts: now, attemptId,
    phase: "retiring", resume: `trantor up ${persona}`, announced: previous?.attemptId === attemptId && previous?.announced };
  mkdirSync(bus, { recursive: true });
  writeFileSync(path, JSON.stringify(record));
  await stopContainers();
  if (!record.announced) {
    const sent = await post("/send", { from: session, to: "all", project, kind: "status",
      text: `${session} retiring — ${reason}; resume with trantor up ${persona}` });
    if (!sent?.ok) throw new Error("seat retirement announcement failed");
    record.announced = true;
    writeFileSync(path, JSON.stringify(record));
  }
  // Sending touches hub presence, so unregister must be the last bus operation.
  const response = await post("/unregister", { session, project });
  if (!response?.ok) throw new Error("seat retirement unregister failed");
  pruneDeadSeatRows({ path: join(bus, "crew-windows.txt"), project, removePersona: persona });
  rmSync(join(bus, `park-${persona}-${project}.json`), { force: true });
  record.phase = "retired";
  writeFileSync(path, JSON.stringify(record));
  return record;
}
