import { createConnection } from "node:net";
import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { busDir } from "../../lib/project.mjs";
import { paneSurfaceEnv, spawnPaneBaton } from "./handoff.mjs";

// A live app owns the banner and replacement. A stale socket left by a crash owns neither.
export function desktopPresent(bus = busDir()) {
  const path = join(bus, "browser.sock");
  if (!existsSync(path)) return Promise.resolve(false);
  return new Promise(resolve => {
    const socket = createConnection(path);
    const finish = present => { clearTimeout(timer); socket.destroy(); resolve(present); };
    const timer = setTimeout(() => finish(true), 250);
    socket.once("connect", () => finish(true));
    socket.once("error", error => finish(!["ENOENT", "ECONNREFUSED"].includes(error.code)));
  });
}

// A crew seat's pane belongs to its runner, which hands off by itself.
const ownsNoPane = env => !!env.TRANTOR_SEAT;

export async function terminalWarning({ sessionId, frac, threshold, auto, bus = busDir(), env = process.env, conf = {}, platform = process.platform }) {
  if (!sessionId || frac == null || ownsNoPane(env)) return "";
  const path = join(bus, `handoff-notice-${String(sessionId).replace(/[^A-Za-z0-9_.-]/g, "_")}.json`);
  if (frac < threshold) { try { unlinkSync(path); } catch {} return ""; }
  if (await desktopPresent(bus)) return "";
  try { if (JSON.parse(readFileSync(path, "utf8")).warned) return ""; } catch {}
  try {
    mkdirSync(bus, { recursive: true });
    writeFileSync(path, JSON.stringify({ warned: true }), { flag: "wx" });
  } catch { return ""; }
  const manual = platform !== "darwin" && (!paneSurfaceEnv(env) || env.TRANTOR_NO_HANDOFF_SPAWN === "1"
    || env.TRANTOR_NO_BATON_SPAWN === "1" || conf.batonSpawn === false);
  if (auto && manual) return `Trantor: context is ${Math.round(frac * 100)}% full; a handoff will be saved after this turn. Then exit this session and run \`claude\` in this project to continue.`;
  return `Trantor: context is ${Math.round(frac * 100)}% full; ${auto
    ? "a fresh session will take over after this turn."
    : "run /trantor:handoff to continue in a fresh session."}`;
}

export async function terminalBaton(projectDir, file, { writeOnly = false, conf = {}, env = process.env } = {}) {
  if (writeOnly || ownsNoPane(env) || env.TRANTOR_NO_HANDOFF_SPAWN === "1" || env.TRANTOR_NO_BATON_SPAWN === "1" || conf.batonSpawn === false) return false;
  const pane = paneSurfaceEnv(env);
  if (!pane || await desktopPresent()) return false;
  return spawnPaneBaton(projectDir, file, pane);
}

export function thinSummaryLine(record) {
  const summary = String(record?.summary || "");
  if (!summary.includes("DEGRADED HANDOFF")) return "";
  const reason = /\*Reason: ([^\n]+)/.exec(summary)?.[1]?.split(". It may")[0] || "a written summary was unavailable";
  return `Trantor: this handoff summary is thin because ${reason.replace(/[\x00-\x1f\x7f]/g, " ")}; it contains only the recent transcript, so read the project notes before continuing.`;
}
