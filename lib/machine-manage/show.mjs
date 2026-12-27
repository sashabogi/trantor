// #18435: machine show — one honest answer about a saved machine for the app's machine page.
import { asString } from "../decode.mjs";
import { readMachinesConfig, resolveMachine } from "../machines.mjs";
import { checkMachine, LOCAL_VERSION } from "../machine-check.mjs";

export const SHOW_AGENTS = ["claude", "codex", "kimi"];
const HEARTBEAT_STATES = ["ok", "missing", "failed"];

export function showMachine(label, { config = readMachinesConfig(), run, sshConfig, check = checkMachine } = {}) {
  label = resolveMachine(label, config);
  const entry = config.machines?.[label];
  if (!entry) throw new Error("Machine not found.");
  const report = check(entry.ssh, run, { sshConfig, allProjects: true });
  const steps = Object.fromEntries(report.steps.map(step => [step.id, step]));
  const result = {
    ok: true,
    label,
    name: asString(entry.name) || label,
    ssh: asString(entry.ssh) || "",
    managed: !!entry.join?.id,
    answering: false,
    checkedAt: report.checkedAt,
    os: null,
    memory: null,
    trantor: { version: null, local: LOCAL_VERSION },
    projects: [],
    agents: SHOW_AGENTS.map(id => ({ id, installed: null, signedIn: null })),
    heartbeat: "unknown",
    missing: [],
    ready: false,
  };
  if (steps.git?.state === "missing") {
    result.missing.push("git");
    result.reason = steps.git.detail;
    result.gitInstall = steps.git.next;
  }
  if (!report.machine) {
    const gate = report.steps.find(step => !["ok", "waiting"].includes(step.state));
    result.reason = gate ? gate.detail : "The machine did not answer.";
    return result;
  }
  result.answering = true;
  result.os = steps.os?.platform === "darwin" ? "macOS" : steps.os?.platform === "linux" ? "Linux" : null;
  result.memory = Number.isFinite(steps.os?.memory) ? steps.os.memory : null;
  result.trantor = { version: steps.trantor?.version ?? null, local: LOCAL_VERSION };
  result.projects = (steps.projects?.projects ?? []).map(row => ({ project: row.project, present: row.present }));
  const agents = steps.agents?.agents ?? [];
  result.agents = SHOW_AGENTS.map(id => {
    const row = agents.find(agent => agent.id === id);
    return { id, installed: row?.installed ?? null, signedIn: row?.signedIn ?? null };
  });
  result.heartbeat = HEARTBEAT_STATES.includes(steps.heartbeat?.state) ? steps.heartbeat.state : "unknown";
  // A null present means an old remote CLI reported the hub without a checkout probe: the app shows
  // "Not checked, update Trantor there". Such a project is not proven, and the CLI itself needs the update.
  const proven = result.projects.some(row => row.present === true);
  const unchecked = steps.projects?.state === "unknown" || result.projects.some(row => row.present === null);
  if (!unchecked && !proven) result.missing.push("project");
  if (!result.agents.some(agent => agent.installed && agent.signedIn !== false)) result.missing.push("signin");
  if (result.heartbeat !== "ok") result.missing.push("heartbeat");
  // Ready also needs a usable hub for every present project; finish setup repairs that as a tools gap.
  const hubRows = steps.hub?.hubs ?? [];
  const usableHub = project => hubRows.some(row => row.project === project && row.configured && row.address !== null);
  const hublessPresent = result.projects.some(row => row.present === true && !usableHub(row.project));
  if (unchecked || hublessPresent || !["node", "trantor", "herdr"].every(id => steps[id]?.state === "ok")) result.missing.push("tools");
  result.ready = result.missing.length === 0;
  return result;
}
