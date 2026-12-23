// The Settings nav model and its search, straight from the artboard's groups (#13994).
import { CREW_SETTINGS_WORDS } from "./CrewSettings";
import { FLEET_SETTINGS_WORDS } from "./FleetSettings";
import { createContext, useContext } from "react";
import type { ConfigMetadata } from "../../../shared/api/config";

export type SectionId =
  | "chat" | "general" | "notifications" | "keyboard" | "accounts" | "phone" | "prompts"
  | "sites" | "agents" | "autonomy" | "tickets" | "seats" | "sessions"
  | "machines" | "source" | "extensions" | "hub" | "identity" | "privacy" | "guardian" | "about";

export type SectionDef = {
  id: SectionId;
  group: "You" | "Crew" | "Code and git" | "System";
  label: string;
  desc: string;
  /** Row-level words the search should also reach (what lives inside the page). */
  rows: readonly string[];
};

export const GROUPS = ["You", "Crew", "Code and git", "System"] as const;

export const HANG_WORDS = "hang watchdog freeze recovery restart relaunch unresponsive timeout seconds";
export const LAYOUT_SETTINGS_WORDS = "workspace layout default column widths left right resize reset orchestrator mixed developer";

export const SECTIONS: readonly SectionDef[] = [
  { id: "general", group: "You", label: "General", desc: "app to open code in, updates", rows: [HANG_WORDS, FLEET_SETTINGS_WORDS, CREW_SETTINGS_WORDS, LAYOUT_SETTINGS_WORDS, "add to chat selection file terminal diff screenshot numbered pins", "terminal select text with a plain drag mouse Option selection", "learning lessons browser rail show hide", "projects folder root directory checkout development TRANTOR_DEV_ROOT", "open code in", "editor", "check for CLI updates at session start desktop notice for CLI updates notifications updateCheck updateDesktopNotify", "check now", "trantor 2.0", "onboarding"] },
  { id: "chat", group: "You", label: "Chat", desc: "agent switching and starting models", rows: ["switch agents from the composer", "ask before switching", "Claude starts with", "Codex starts with", "starting model per project"] },
  { id: "notifications", group: "You", label: "Notifications", desc: "when Trantor interrupts you", rows: ["notify", "alerts", "background"] },
  { id: "keyboard", group: "You", label: "Keyboard", desc: "every shortcut, grouped", rows: ["shortcuts", "keys", "chord", "command palette", "go to file", "quick open"] },
  { id: "accounts", group: "You", label: "Accounts and providers", desc: "logins, keys, plan status", rows: ["api key", "login", "keychain", "provider", "plan", "low balance (USD) (EUR) (CNY) threshold prepaid currency lowBalance.USD lowBalance.EUR lowBalance.CNY low quota (%) percent percentage remaining lowQuotaPct publish usage and warnings snapshots hubs publishUsage"] },
  { id: "phone", group: "You", label: "Phone", desc: "pairing, what it may do", rows: ["pair", "qr", "iphone", "relay chat"] },
  { id: "prompts", group: "You", label: "Saved prompts", desc: "named prompts for the composer and Cmd-J", rows: ["quick commands", "run", "reuse"] },
  { id: "agents", group: "Crew", label: "Agents and harnesses", desc: "installed CLIs, launch commands", rows: ["installed", "default agent", "launch command", "codex", "claude code", "agent clis", "versions", "compatibility"] },
  { id: "autonomy", group: "Crew", label: "Autonomy and permissions", desc: "what runs without asking", rows: ["commit", "push", "handoff mode", "baton", "automatic", "dials", "overseer", "your session", "agent permissions", "ask before acting", "act without asking", "harness", "scope", "checks on finished cards tests failed check send back to the seat rounds"] },
  { id: "tickets", group: "Crew", label: "Tickets", desc: "approve new tickets automatically, or stop and ask you", rows: ["capture tickets approval approve automatically stop and ask me per project recorder people"] },
  { id: "seats", group: "Crew", label: "Seats", desc: "retirement, commit authors, environment and limits", rows: ["seatRetirement.idleHours seatRetirement.keep idle hours", "commitAuthor name email git", "per-seat env files", "runner limits token budget turn time timeout per machine TRANTOR_CARD_TOKEN_BUDGET TRANTOR_CARD_CONTEXT_CAP TRANTOR_CARD_CAP_MIN_STEPS TRANTOR_CARD_CAP_MAX_HANDOFFS TRANTOR_TURN_MAX_MS TRANTOR_TURN_CEILING_MS TRANTOR_TURN_WATCHDOG_MS"] },
  { id: "sessions", group: "Crew", label: "Sessions and handoffs", desc: "restore, context and handoff behavior", rows: ["terminal prompts in chat questions permissions elicitations", "use review tabs for changes and commits center preview history file diff", "remember per project session face chat terminal review target restore memory", "show system messages all compact hide chat envelopes harness raw", "hide seats idle longer than seat tabs strip overflow off 30m 1h 2h 4h", "resumeOnRestore reboot frozenProjects", "idle orchestrator panes paneRetireHours off unattended sweep", "contextWarnFrac threshold percent warning", "contextWindow tokens auto", "autoHandoffPrompt handoffPromptTimeout timeout seconds", "batonSpawn successor batonClose predecessor autoCloseOriginal window", "operatorNames list", "probes commands per project file path"] },
  { id: "sites", group: "Code and git", label: "Sites", desc: "Project settings · browser addresses and default mode", rows: ["projects sites production staging local dev browser wide column"] },
  { id: "source", group: "Code and git", label: "Source control", desc: "who may land and push in each mode", rows: ["git policy", "land", "push", "integrate", "orchestrator", "mixed", "developer", "override", "review-gated", "click"] },
  { id: "extensions", group: "Code and git", label: "Extensions and tools", desc: "opens its own screen", rows: ["mcp", "open vsx"] },
  { id: "hub", group: "System", label: "Hub", desc: "Project connections", rows: ["hub", "pins", "reachable"] },
  { id: "machines", group: "System", label: "Machines", desc: "Computers, names and seat placement", rows: ["tailnet", "tailscale", "ssh", "add a machine", "health heartbeat healthHeartbeat publish runner this machine label local hostname machineLabel load meter refresh interval poll per core"] },
  { id: "identity", group: "System", label: "Identity and keys", desc: "signed requests, keychain", rows: ["signed", "key", "identity"] },
  { id: "privacy", group: "System", label: "Privacy", desc: "Names blocked from commits", rows: ["leak deny list name to block masking reveal add remove leak-deny.txt"] },
  { id: "guardian", group: "System", label: "Resource guardian", desc: "Runaway workers and memory limits", rows: ["guardian mode dry run report only (dry run) stop runaway workers resourceGuardian.dryRun", "per-tree memory cap (GiB) per tree GiB bytes resourceGuardian.treeBytes", "keep list executables exemptions resourceGuardian.keep", "remaining thresholds read only sampleMs orphanMs orphanBytes swapGrowthBytes swapWindowMs pressureMs pressureMinBytes stopIntervalMs psiSomeAvg10 graceMs"] },
  { id: "about", group: "System", label: "About", desc: "version, release notes", rows: ["version", "what's new", "release notes", "changelog"] },
];

/** True when every word of the query appears in the joined texts (an empty query matches). */
export function rowMatches(query: string, ...texts: string[]): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const hay = texts.join(" ").toLowerCase();
  return words.every(w => hay.includes(w));
}

function configSection(key: string): SectionId | null {
  if (key.startsWith("projects.") && key.endsWith(".sites")) return "sites";
  if (key.startsWith("seatRetirement.") || key.startsWith("projects.")) return "seats";
  if (["resumeOnRestore", "frozenProjects", "paneRetireHours", "contextWindow", "contextWarnFrac", "autoHandoffPrompt", "handoffPromptTimeout", "batonSpawn", "batonClose", "autoCloseOriginal", "operatorNames"].includes(key)) return "sessions";
  if (key.startsWith("lowBalance.") || ["lowQuotaPct", "publishUsage"].includes(key)) return "accounts";
  if (key.startsWith("update")) return "general";
  if (["machineLabel", "healthHeartbeat"].includes(key)) return "machines";
  if (key.startsWith("resourceGuardian.")) return "guardian";
  if (key === "codeModeProjects") return "source";
  return null;
}

export function configBaseKey(key: string): string {
  return key.replace(/\.<[^>]+>/g, "");
}

function sectionUsesConfig(section: SectionDef, key: string): boolean {
  return section.rows.some(row => row.includes(configBaseKey(key)));
}

/** Sections whose own text or schema-backed controls match the query. */
export function filterSections(query: string, schema: readonly ConfigMetadata[] = []): SectionDef[] {
  const registryHits = schema.filter(entry => rowMatches(query, entry.key, entry.doc));
  return SECTIONS.filter(section => registryHits.some(entry => configSection(entry.key) === section.id && sectionUsesConfig(section, entry.key))
    || rowMatches(query, section.label, section.desc, section.group, section.rows.join(" ")));
}

/** The rows of one page that the search keeps; a search that only matched the page keeps every row (#14268). */
export function keptRows(query: string, section: string, words: Readonly<Record<string, string>>): ReadonlySet<string> {
  const keys = Object.keys(words);
  const hits = keys.filter(k => rowMatches(query, section, words[k] ?? ""));
  return new Set(hits.length ? hits : keys);
}

export const SettingsSchemaContext = createContext<readonly ConfigMetadata[]>([]);

export function useKeptRows(query: string, section: string, words: Readonly<Record<string, string>>): ReadonlySet<string> {
  const schema = useContext(SettingsSchemaContext);
  const enriched = Object.fromEntries(Object.entries(words).map(([row, fallback]) => {
    const entries = schema.filter(entry => fallback.includes(configBaseKey(entry.key)));
    return [row, [fallback, ...entries.flatMap(entry => [entry.key, entry.doc])].join(" ")];
  }));
  return keptRows(query, section, enriched);
}
