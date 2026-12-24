import { mkdirSync, readFileSync, readlinkSync, symlinkSync, unlinkSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { isProjectId } from "./project.mjs";
import { orchestratorAdapter } from "./orchestrator-agents.mjs";

export const SWITCH_DEADLINES = { boundary: 17 * 60_000, recap: 90_000, cadence: 3000 };

export function lockSwitch(directory, project) {
  if (!isProjectId(project)) throw new Error("Invalid project id");
  mkdirSync(directory, { recursive: true });
  const file = join(directory, `${project}.lock`);
  try { symlinkSync(String(process.pid), file); }
  catch (error) {
    if (error.code !== "EEXIST") throw error;
    const owner = readlinkSync(file);
    try { process.kill(Number(owner), 0); }
    catch (probe) {
      if (probe.code !== "ESRCH" || readlinkSync(file) !== owner) throw error;
      unlinkSync(file);
      return lockSwitch(directory, project);
    }
    throw new Error(`already switching: ${project}`);
  }
  return () => unlinkSync(file);
}

export function handoffReceipt(file, agent, predecessor) {
  const record = JSON.parse(readFileSync(file, "utf8"));
  const claim = record.claim;
  const claimed = !!claim?.session_id && claim.session_id !== predecessor
    && (claim.agent || "claude") === agent;
  const recapped = claimed && record.consumed === true && !record.superseded
    && record.consumedBy?.session_id === claim.session_id && record.consumedBy?.token === claim.token
    && record.states?.some(s => s.state === "recapped" && s.by === claim.session_id);
  return { claimed, recapped, record };
}

// herdr reports a finished, unviewed turn as "done" and a viewed one as "idle"; both are a boundary.
export const atTurnBoundary = status => status === "idle" || status === "done";

async function waitForBoundary(runtime, until) {
  while (true) {
    if (runtime.now() >= until) throw new Error("Turn boundary deadline expired; predecessor left running");
    const status = await runtime.status();
    if (atTurnBoundary(status)) return;
    await runtime.sleep();
  }
}

// Rollback only has to prove the predecessor is back: a fresh claim is enough, because the recap
// lands at the end of the restored session's first turn and that turn can run past the deadline (#17435).
async function awaitRecap(runtime, file, agent, predecessor, deadline, { claimSuffices = false } = {}) {
  const until = runtime.now() + deadline;
  let claimed = false;
  while (true) {
    const receipt = handoffReceipt(file, agent, predecessor);
    claimed ||= receipt.claimed;
    if (receipt.recapped || (claimSuffices && receipt.claimed)) return receipt.record;
    if (runtime.now() >= until) throw new Error(claimed ? "No recap before deadline" : "No claim before deadline");
    await runtime.sleep();
  }
}

// #17989: a switch ends the session, and its helpers with it, so it waits for them.
async function refuseWithHelpers(runtime, previous) {
  const names = await runtime.helpersAtWork?.(previous) || [];
  if (names.length) throw new Error(`Helpers still work in this session (${names.join(", ")}). Switch when they are done, or hand off without changing the agent: that keeps them running`);
}

// Both entrypoints use this transaction; runtime isolates the process, hub and clock boundaries.
export async function switchOrchestrator({ project, agent, model = "", reason = "clicked", runId = randomUUID() }, runtime) {
  orchestratorAdapter(agent);
  if (!/^[a-zA-Z0-9-]{1,100}$/.test(runId)) throw new Error("Invalid switch run id");
  const unlock = lockSwitch(runtime.lockDirectory, project);
  const record = { id: runId, project, agent, model, pid: process.pid, startedAt: runtime.now(), stages: [], result: null };
  const filePath = join(runtime.lockDirectory, `${project}-${runId}.json`);
  const persist = () => {
    writeFileSync(`${filePath}.tmp`, JSON.stringify(record) + "\n", { mode: 0o600 });
    renameSync(`${filePath}.tmp`, filePath);
  };
  const progress = async (stage, detail = {}) => {
    const event = { project, stage, agent, model, runId, ts: runtime.now(), ...detail };
    record.stages.push(event);
    persist();
    await runtime.progress(event);
  };
  const finish = result => {
    record.result = result;
    record.finishedAt = runtime.now();
    persist();
    return { ...result, runId };
  };
  let file = "", predecessorStopped = false, successorAttempted = false;
  try {
    persist();
    const previous = await runtime.previous();
    record.previousAgent = previous.agent;
    await refuseWithHelpers(runtime, previous);
    await progress("writing handoff");
    await progress("waiting for turn");
    const boundaryDeadline = runtime.now() + runtime.deadlines.boundary;
    do {
      await waitForBoundary(runtime, boundaryDeadline);
      file = await runtime.writeHandoff(previous, reason);
      // A new turn during the writer requires a new boundary snapshot within the original budget.
    } while (!atTurnBoundary(await runtime.status()));
    await refuseWithHelpers(runtime, previous);
    await progress("stopping");
    const retirementId = randomUUID();
    try {
      // A failed response can follow a successful fence or kill, so both belong to the rollback boundary.
      await runtime.fence(retirementId);
      await runtime.stop();
      predecessorStopped = true;
      await progress(`starting ${agent}`);
      const ready = await runtime.ready(agent);
      if (ready !== "ready") throw new Error(`${agent}: ${ready}`);
      successorAttempted = true;
      await runtime.open({ agent, model });
      await runtime.kickoff(agent, () => handoffReceipt(file, agent, previous.id), file);
      await awaitRecap(runtime, file, agent, previous.id, runtime.deadlines.recap);
      await progress("recap confirmed");
      await runtime.save({ agent, model });
      return finish({ ok: true, project, agent, model, handoff: file });
    } catch (failure) {
      const reason = failure.message;
      try {
        try {
          if (successorAttempted) { await runtime.fence(); await runtime.stop(); }
        } finally {
          await runtime.unfence(retirementId);
        }
        await runtime.releaseHandoff(file);
        await progress(`starting ${previous.agent}`, { rollback: true, reason });
        await runtime.open(previous);
        await runtime.kickoff(previous.agent, () => handoffReceipt(file, previous.agent, previous.id), file);
        await awaitRecap(runtime, file, previous.agent, previous.id, runtime.deadlines.recap, { claimSuffices: true });
      } catch (rollback) {
        throw new Error(`${reason}; rollback failed: ${rollback.message}; handoff remains at ${file}`);
      }
      await progress("rolled back", { reason, restoredAgent: previous.agent });
      return finish({ ok: false, rolledBack: true, project, reason, restoredAgent: previous.agent, handoff: file });
    }
  } catch (error) {
    finish({ ok: false, reason: error.message, predecessorStopped, handoff: file });
    await progress("failed", { reason: error.message, predecessorStopped, handoff: file });
    throw error;
  } finally { unlock(); }
}
