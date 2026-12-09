import { join } from "node:path";

export function restoreCandidates({ rows, configured, frozen = [], dismissed = [], sessions = new Map(), live = new Set() }) {
  const projects = [...new Set(rows.filter(row => row.kind === "orch").map(row => row.project))];
  return projects.filter(project => configured.includes(project)
    && !frozen.includes(project)
    && !live.has(project)
    && !dismissed.some(item => item.project === project && item.sessionId === sessions.get(project)));
}

export const RESTORE_FIX = "trantor herdr refresh-restore";

export function rebootRestoreStatus({ home, readText, platform = process.platform }) {
  const bus = join(home, ".agent-bus");
  const raw = readText(join(bus, "config.json"));
  const cfg = raw ? JSON.parse(raw) : {};
  const configured = Array.isArray(cfg.resumeOnRestore) ? cfg.resumeOnRestore : [];
  const rows = (readText(join(bus, "crew-windows.txt")) || "").split("\n").map(line => {
    const [project, kind] = line.split("\t");
    return { project, kind };
  });
  const sessions = new Map((readText(join(bus, "orch-sessions.txt")) || "").split("\n").map(line => line.split("\t")));
  const projects = restoreCandidates({ rows, configured, sessions,
    frozen: cfg.frozenProjects || [], dismissed: cfg.dismissedSessions || [] }).sort();
  const summary = projects.length ? `a reboot would restore: ${projects.join(", ")}`
    : configured.length ? "nothing: no eligible orchestrators (opted-in projects are untracked, frozen or dismissed)"
    : "nothing: no project opted in";
  const script = readText(join(home, "Library", "LaunchAgents", "trantor-herdr-restore.sh"));
  const pathFixed = !!script?.split("\n").some(line => !line.trimStart().startsWith("#") && line.includes('PATH="$(dirname "$HERDR_BIN"):$PATH"'));
  return { projects, summary, pathFixed, pathSummary: platform !== "darwin"
    ? "herdr restore PATH fix: not applicable (not macOS)"
    : pathFixed ? "herdr restore PATH fix: installed" : "herdr restore PATH fix: missing",
    issue: platform === "darwin" && !pathFixed };
}
