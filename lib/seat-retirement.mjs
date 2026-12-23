import { spawnSync } from "node:child_process";
import { parkSeatWork } from "./seat-park.mjs";
import { trimSeatOutputs } from "./disk.mjs";
import { readFileSync, writeFileSync, renameSync, statSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseRow } from "../bin/crew/state.mjs";
import { runnerMissing } from "../bin/crew/processes.mjs";
import { readTurnState } from "./turnstate.mjs";
import { openSeatState, readSeatState } from "./seat-state.mjs";

export function seatRetirementPolicy(config = {}, project = "") {
  const setting = config.seatRetirement || {};
  const hours = Number(setting.idleHours ?? 2);
  return { idleMs: Number.isFinite(hours) && hours > 0 ? hours * 3600000 : 0,
    keep: Array.isArray(setting.keep?.[project]) ? setting.keep[project] : [] };
}

export function seatRetirementReason({ persona, now, lastTurnAt, park, owed, turning, cards, policy, openContract }) {
  if (policy.keep.includes(persona)) return "";
  if (owed || turning || openContract || !Array.isArray(cards)) return "";
  if (!policy.idleMs || !Number.isFinite(lastTurnAt) || now - lastTurnAt < policy.idleMs) return "";
  if (["exhausted", "budget", "budget-stop", "token-budget"].includes(park?.reason)) return "";
  const doing = cards.filter(card => card.status === "doing");
  if (doing.some(card => now - Math.max(lastTurnAt, Number(card.updated) || 0) < 6 * 3600000)) return "";
  return doing.length ? "idle beyond the six-hour doing grace period" : `idle for ${policy.idleMs / 3600000}h without work`;
}

export function seatRetirementDescription(policy) {
  return `Seat retirement: idle ${policy.idleMs ? `${policy.idleMs / 3600000}h` : "disabled"}, six-hour doing grace, owed work and exhausted/budget parks held, keep: ${policy.keep.join(", ") || "none"}`;
}

// Only remove local seat rows; workspace and orchestrator rows belong to their own lifecycle.
export function pruneDeadSeatRows({ path, project, commands, now = Date.now(), graceMs = 300000, removePersona = "", onlyPersona = "", dir = "" }) {
  let source;
  try {
    if (!removePersona && graceMs && now - statSync(path).mtimeMs < graceMs) return [];
    source = readFileSync(path, "utf8");
  } catch (error) { if (error.code === "ENOENT") return []; throw error; }
  const removed = [];
  const kept = source.split("\n").filter(line => {
    if (!line) return false;
    const row = parseRow(line);
    if (row.project !== project || !["herdr", "cmux", "win", "tmux"].includes(row.kind)) return true;
    if (onlyPersona && row.persona !== onlyPersona) return true;
    const dead = removePersona ? row.persona === removePersona
      : runnerMissing(commands, dirname(path), project, row.persona, dir);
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

// An explicit restart checks its runner now, even when a sibling just touched the shared file.
export function releaseDeadSeat(ctx, persona, run = spawnSync) {
  const result = run("ps", ["-axww", "-o", "command="], { encoding: "utf8", timeout: 5000, maxBuffer: 16 * 1024 ** 2 });
  if (result.status !== 0 || !result.stdout.trim()) throw new Error("cannot verify runner processes");
  return pruneDeadSeatRows({ path: ctx.statePath, project: ctx.project, onlyPersona: persona,
    commands: result.stdout.split("\n"), graceMs: 0, dir: ctx.dir });
}

// Use only a handle the current terminal and the seat row agree on. Never close a workspace.
export function closeRetiredPane(rows, env = process.env, run = spawnSync) {
  const actions = {
    herdr: [env.HERDR_PANE_ID, "herdr", ["pane", "close"]],
    cmux: [env.CMUX_SURFACE_ID, "cmux", ["close-surface", "--surface"]],
    tmux: [env.TMUX_PANE, "tmux", ["kill-pane", "-t"]],
  };
  for (const row of rows) {
    const action = actions[row.kind];
    if (!row.handle || action?.[0] !== row.handle) continue;
    const result = run(action[1], [...action[2], row.handle], { timeout: 5000, stdio: "ignore" });
    return result.status === 0;
  }
  return false;
}

function requireCleanWorktree(cwd) {
  const status = spawnSync("git", ["status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none"],
    { cwd, encoding: "utf8", timeout: 30000 });
  if (status.status !== 0 || status.stdout.trim()) throw new Error("cannot confirm a clean worktree before retirement");
}

export async function retireIdleSeat({ bus, project, persona, session, reason, sid, now, attemptId, post, stopContainers,
  worktree, sharedWorktree, cards = [], park = parkSeatWork, clean = trimSeatOutputs, log = console.log, quiet = async () => true }) {
  const working = () => readTurnState(persona, project, bus)?.phase === "working";
  if (working()) throw new Error("seat is working");
  if (sharedWorktree) requireCleanWorktree(sharedWorktree);
  const path = join(bus, `retired-${persona}-${project}.json`);
  let previous = null;
  try { previous = JSON.parse(readFileSync(path, "utf8")); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  const retry = !!previous && previous.attemptId === attemptId;
  const record = { project, persona, session, reason, sid, ts: now, attemptId,
    phase: "retiring", resume: `trantor up ${persona}`, announced: retry && previous.announced,
    pending: previous?.phase === "retiring" ? previous.pending : null,
    noted: retry ? previous.noted || [] : [], snapshot: retry ? previous.snapshot : null };
  mkdirSync(bus, { recursive: true });
  const save = () => {
    const tmp = path + "." + process.pid;
    writeFileSync(tmp, JSON.stringify(record));
    renameSync(tmp, path);
  };
  save();
  if (worktree) {
    const snapshot = park({ project, persona, worktree, pending: record.pending,
      remember: branch => { record.pending = branch; save(); } });
    record.pending = null;
    if (snapshot.branch || !record.snapshot) record.snapshot = snapshot;
    save();
  }
  if (working()) throw new Error("seat is working");
  await stopContainers();
  if (!await quiet() || working()) throw new Error("new work arrived during retirement");
  if (worktree) {
    const results = await clean({ project, seat: persona, worktree, retiring: true, log });
    record.freed = results.filter(result => result.ok).reduce((n, result) => n + result.bytes, 0);
    save();
  }
  if (!await quiet() || working()) throw new Error("new work arrived during retirement");
  const parked = record.snapshot?.branch ? ` Changes saved on ${record.snapshot.branch}. Restore with git stash apply --index ${record.snapshot.branch}.` : "";
  const text = `${session} retiring — ${reason}. resume with ${record.resume}.${parked}`;
  for (const card of cards) {
    if (!["doing", "testing", "blocked"].includes(card.status) || card.assignee !== session || record.noted.includes(card.id)) continue;
    const note = text + (record.snapshot?.sha ? " verified at " + record.snapshot.sha : "");
    const result = await post("/task/update", { id: card.id, project, by: session, note });
    if (!result?.ok) throw new Error("retirement note failed on #" + card.id);
    record.noted.push(card.id);
    save();
  }
  if (!record.announced) {
    const sent = await post("/send", { from: session, to: "all", project, kind: "status", text });
    if (!sent?.ok) throw new Error("seat retirement announcement failed");
    record.announced = true;
    save();
  }
  // Sending touches hub presence, so unregister must be the last bus operation.
  if (!await quiet() || working()) throw new Error("new wake before unregister");
  if (worktree || sharedWorktree) requireCleanWorktree(worktree || sharedWorktree);
  const response = await post("/unregister", { session, project, retiring: true });
  if (!response?.ok) throw new Error("seat retirement unregister failed");
  const rows = pruneDeadSeatRows({ path: join(bus, "crew-windows.txt"), project, removePersona: persona });
  if (readSeatState(bus, persona, project)?.park) openSeatState(bus, persona, project).update({ park: null });
  record.phase = "retired";
  save();
  return { ...record, rows };
}
