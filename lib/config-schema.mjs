import { QUOTA_HEADROOM_MAX_AGE_MS } from "./quota-continuation.mjs";
import { z } from "zod";
import { DEFAULTS as guardianDefaults } from "./guardian/rules.mjs";
import { MACHINE_ID } from "./machines.mjs";
import { isProjectId } from "./project.mjs";
import { parseRemote } from "./carry/remote.mjs";
import { CONFIG_PLACES } from "./config-places.mjs";

const line = z.string().trim().min(1).refine(value => !/[\r\n\0]/.test(value), "Use a single nonempty line");
const names = z.array(line).refine(value => new Set(value).size === value.length, "Remove duplicate entries");
const projects = z.array(line.refine(isProjectId, "Invalid project ID"));
const nonnegative = z.number().finite().nonnegative();
const positiveInteger = z.number().int().positive();
const authorEmail = line.refine(value => /^[^\s@]+@[^\s@]+$/.test(value), "Invalid email");
const author = z.object({ name: line, email: authorEmail }).strict();
const carryRemote = shared => line.refine(value => {
  try { parseRemote(value, "demo"); return !shared || value.includes("<project>"); } catch { return false; }
}, shared ? "Use host:/path/<project>.git, ssh://host/path/<project>.git or /path/<project>.git" : "Use host:/path/name.git, ssh://host/path/name.git or /path/name.git");
const seatMachine = line.refine(value => MACHINE_ID.test(value), "Use the ID of an added machine, or here");
const setting = (key, type, fallback, validator, doc) => ({ key, type, default: fallback, validator, doc, ...CONFIG_PLACES[key] });

// Only these paths may be written by the Settings CLI. Project IDs may contain dots.
export const CONFIG_SCHEMA = [
  setting("live.open", "string", "self", z.enum(["self", "sign"]), "Open Live by itself, or show only its sign."),
  setting("history.enabled", "boolean", true, z.boolean(), "Keep a redacted local index of project chats for history search."),
  setting("capture.serviceUrl", "string", "", z.union([z.literal(""), z.string().url().refine(value => {
    const url = new URL(value);
    return /^https?:$/.test(url.protocol) && !url.username && !url.password && !url.search && !url.hash;
  }, "Use an http or https service URL without credentials, query or fragment")]), "Capture service URL for the hub relay; CAPTURE_RELAY_KEY stays in the hub environment. Restart the hub after changing this setting."),
  setting("carryRemote", "string", "", carryRemote(true), "Private git location for unfinished work, for example host:/path/<project>.git. Must contain <project>. Public hosts and the project's own remotes are refused."),
  setting("projects.<project>.carryRemote", "string", "", carryRemote(false), "Private git location for this project's unfinished work, instead of carryRemote."),
  setting("carryMaxFileMb", "number", 20, positiveInteger, "Changed files larger than this many megabytes are left out of carried work."),
  setting("codeModeProjects", "string[]", [], projects, "Projects whose Claude orchestrator starts in Code Mode."),
  setting("seatRetirement.idleHours", "number", 2, nonnegative, "Retire idle crew seats after this many hours; zero disables idle retirement."),
  setting("seatRetirement.keep.<project>", "string[]", [], names, "Keep these seats running in this project regardless of idle age."),
  setting("sharedFiles", "string", "link", z.enum(["link", "clone", "off"]), "Machine default for sharing local env files and node_modules with seat worktrees: link, clone, or off. Project worktree declarations override it; existing seat paths are kept."),
  setting("projects.<project>.map.namer", "string", "", z.enum(["auto", "codex", "claude", "kimi"]), "Which agent names this project's map: auto picks the provider plan with the most quota left. Empty means the map keeps its fallback names; setting this is the operator's yes to model calls for naming."),
  setting("projects.<project>.map.update", "string", "never", z.enum(["never", "daily"]), "Update the project map by itself: never, or after a day with commits. No model call ever happens without map.namer set."),
  setting("projects.<project>.sites", "object", { sites: [] }, z.object({ sites: z.array(z.object({ name: line, url: z.string().url().refine(value => /^https?:\/\//.test(value), "Use http or https") }).strict()) }).strict(), "Named browser sites for this project, entered by the operator."),
  setting("projects.<project>.commitAuthor", "object", null, author, "Override both Git author name and email for this project's seat commits."),
  setting("projects.<project>.commitAuthor.name", "string", "", line, "Git author name for seat commits; requires an email too."),
  setting("projects.<project>.commitAuthor.email", "string", "", authorEmail, "Git author email for seat commits; requires a name too."),
  setting("resumeOnRestore", "string[]", [], projects, "Projects whose interrupted orchestrators may resume after reboot."),
  setting("frozenProjects", "string[]", [], projects, "Projects excluded from automatic restore."),
  setting("paneRetireHours", "number", 24, nonnegative, "Idle orchestrator retirement hours; automatic retirement requires an explicit positive setting."),
  setting("contextWindow", "number", 0, z.number().int().nonnegative(), "Explicit context window in tokens; zero or auto uses model and Claude settings."),
  setting("contextWarnFrac", "number", 0.9, z.number().positive().max(0.9), "Context fraction at which to warn or hand off (at most 0.9)."),
  setting("autoHandoffPrompt", "boolean", false, z.boolean(), "Offer a fresh-session prompt automatically at handoff."),
  setting("handoffPromptTimeout", "number", 25, positiveInteger, "Seconds before the automatic handoff prompt times out."),
  setting("batonSpawn", "boolean", true, z.boolean(), "Allow handoff to open a successor session."),
  setting("batonClose", "boolean", true, z.boolean(), "Allow successful handoff to close the predecessor."),
  setting("autoCloseOriginal", "boolean", false, z.boolean(), "Allow automatic handoff to close the original window."),
  setting("operatorNames", "string[]", [], names, "Names recognized as operator actions in carried session state."),
  ...Object.entries({ USD: 5, CNY: 35, EUR: 5 }).map(([currency, value]) =>
    setting(`lowBalance.${currency}`, "number", value, nonnegative, `Warn when prepaid ${currency} balance falls below this amount.`)),
  setting("lowBalance.<currency>", "number", null, nonnegative, "Low prepaid balance threshold for another three-letter currency."),
  setting("lowQuotaPct", "number", 15, z.number().min(0).max(100), "Warn when remaining provider quota falls below this percentage."),
  setting("quotaHeadroomMaxAgeMs", "number", QUOTA_HEADROOM_MAX_AGE_MS, positiveInteger, "Maximum age in milliseconds of clear quota headroom used for exhaustion continuation; machine heartbeat freshness is separate."),
  setting("publishUsage", "boolean", true, z.boolean(), "Publish this machine's provider usage snapshots to its hubs."),
  setting("updateCheck", "boolean", true, z.boolean(), "Check for CLI releases at session start."),
  setting("updateCheckTtlHours", "number", 6, z.number().positive(), "Hours to cache the CLI release check."),
  setting("updateDesktopNotify", "boolean", false, z.boolean(), "Show native notifications for CLI releases at session start."),
  setting("machineLabel", "string", "", z.string().regex(/^[a-z0-9-]{1,24}$/), "Stable local machine ID; when unset the runner uses the hostname."),
  setting("seatMachine", "string", "", seatMachine, "Machine ID where trantor up starts new seats when --machine is not given; here means this machine. A seat that cannot start there starts here, with the reason."),
  setting("projects.<project>.seatMachine", "string", "", seatMachine, "Machine ID where this project's new seats start, instead of seatMachine; here means this machine."),
  setting("runMinFreeMb", "number", 2048, nonnegative, "trantor run uses this machine instead of the default one when that has less free memory than this many megabytes."),
  setting("enrollSocket", "string", "", line.refine(value => value.startsWith("/"), "Use the full path of the socket"), "Unix socket of the enrolment service. New seats of this account ask it for their invite instead of using an owner key. Linux only."),
  setting("healthHeartbeat", "boolean", true, z.boolean(), "Publish runner machine-health heartbeats."),
  setting("diskCleanSimulators", "boolean", true, z.boolean(), "Let the disk job delete or erase simulator devices that agents made and no longer use."),
  setting("diskSimulatorIdleDays", "number", 3, z.number().int().min(1).max(90), "A simulator an agent made is planned for deletion after this many days without use, once its card is done or its seat is gone."),
  setting("resourceGuardian.dryRun", "boolean", true, z.boolean(), "Report resource-guardian actions without stopping workers."),
  setting("resourceGuardian.keep", "string[]", guardianDefaults.keep, z.array(line.refine(value => !/[/\\]/.test(value), "Use executable basenames")), "Extra executables the guardian must keep; built-in exemptions always apply."),
  ...Object.entries(guardianDefaults).filter(([key]) => !["keep", "dryRun"].includes(key)).map(([key, value]) =>
    setting(`resourceGuardian.${key}`, "number", value,
      ["pressureMs", "stopIntervalMs"].includes(key) ? z.number().min(30000) : z.number().positive(), {
        sampleMs: "Milliseconds between process samples.",
        orphanMs: "Minimum orphan age in milliseconds before reclaiming a worker.",
        orphanBytes: "Minimum orphan memory in bytes before reclaiming a worker.",
        treeBytes: "Maximum memory in bytes for one worker process tree.",
        swapGrowthBytes: "Swap growth in bytes that indicates memory pressure.",
        swapWindowMs: "Window in milliseconds over which swap growth is measured.",
        pressureMs: "Milliseconds of sustained memory pressure before reclaiming workers.",
        pressureMinBytes: "Minimum worker-tree bytes to reclaim under pressure.",
        stopIntervalMs: "Minimum milliseconds between guardian stops.",
        psiSomeAvg10: "Linux PSI percentage above which memory pressure is active.",
        graceMs: "Milliseconds between terminating and killing an unresponsive worker.",
        idleOrphanMs: "Minimum age in milliseconds before a leftover process of an agent session is listed as idle.",
        idleWindowMs: "Window in milliseconds over which the processor time of a leftover process is measured.",
        idleCpuMs: "Most processor time in milliseconds a leftover process may use in that window and still count as idle.",
      }[key])),
];

const unsafe = new Set(["__proto__", "prototype", "constructor"]);
const safeName = name => !name.split(".").some(part => unsafe.has(part));

export function resolveConfigSetting(key) {
  if (!safeName(key)) throw new Error("Unknown config key");
  const exact = CONFIG_SCHEMA.find(row => row.key === key && !row.key.includes("<"));
  if (exact) return { ...exact, parts: key.split(".") };
  for (const row of CONFIG_SCHEMA.filter(row => row.key.includes("<"))) {
    const token = row.key.includes("<project>") ? "<project>" : "<currency>";
    const [prefix, suffix] = row.key.split(token);
    if (!key.startsWith(prefix) || !key.endsWith(suffix)) continue;
    const name = key.slice(prefix.length, suffix ? -suffix.length : undefined);
    if (!(token === "<project>" ? isProjectId(name) : /^[A-Z]{3}$/.test(name))) continue;
    return { ...row, key, parts: [...prefix.split(".").filter(Boolean), name, ...suffix.split(".").filter(Boolean)] };
  }
  throw new Error(`Unknown config key: ${key}`);
}

export function validateConfigValue(key, value) {
  const row = resolveConfigSetting(key);
  const parsed = row.validator.safeParse(key === "contextWindow" && value === "auto" ? 0 : value);
  if (!parsed.success) throw new Error(`Invalid value for ${key}: ${parsed.error.issues.map(issue => issue.message).join("; ")}`);
  return parsed.data;
}

export const configMetadata = ({ key, type, default: fallback, doc }) => ({ key, type, default: fallback, doc });
