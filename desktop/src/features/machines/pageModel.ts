// What the machine pages say (#18436): the CLI's JSON shapes and the plain words made from them.
import type { AgentId, Agent } from "./onboardingTypes";
import { AGENT_NAMES } from "./onboardingTypes";

/** present is null when the Trantor on that machine is too old to say. */
export type MachineProject = { project: string; present: boolean | null };
export const UNCHECKED = "Not checked, update Trantor there";
/** It has projects or it hasn't: a Trantor that old can't tell. */
export const UNLISTED = "Projects not known, update Trantor there";
export type Missing = "git" | "project" | "signin" | "heartbeat" | "tools";
export type MachineShow = {
  label: string; name: string; ssh: string; answering: boolean; reason?: string; gitInstall?: string; checkedAt: number | string;
  os: "macOS" | "Linux" | null; memory: number | null;
  trantor: { version: string | null; local: string };
  /** false: saved by hand, so there is no managed route to set it up over. Absent means true. */
  managed?: boolean;
  projects: MachineProject[]; agents: Agent[];
  heartbeat: "ok" | "missing" | "failed" | "unknown"; missing: Missing[]; ready: boolean;
};
export type KnownProject = { project: string; bytes: number | null; copy: "ok" | "no-folder" | "no-commit"; there?: boolean | null };

export const managed = (show: MachineShow | undefined) => show?.managed !== false;

export type Standing = "ready" | "not-ready" | "silent" | "busy";
export const STANDING = {
  ready: { tone: "ok", word: "Ready" },
  "not-ready": { tone: "warn", word: "Not ready yet" },
  silent: { tone: "neutral", word: "Not answering" },
  busy: { tone: "neutral", word: "Setting up" },
} as const satisfies Record<Standing, { tone: "ok" | "warn" | "neutral"; word: string }>;

export function standing(show: MachineShow | undefined, busy: boolean, unfinished = false): Standing | null {
  if (busy) return "busy";
  if (!show) return null;
  if (!show.answering) return "silent";
  return show.ready && !unfinished ? "ready" : "not-ready";
}

/** "A", "A and B", "A, B and C". */
export function listed(words: readonly string[]): string {
  return words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
}
export function plural(count: number, one: string): string { return `${count} ${one}${count === 1 ? "" : "s"}`; }

export function projectsPart(show: MachineShow): string {
  if (!show.answering) return show.projects.length ? plural(show.projects.length, "project") : "";
  const count = show.projects.filter(row => row.present !== false).length;
  return count ? plural(count, "project") : show.missing.includes("project") ? "No projects on it yet" : UNLISTED;
}
export function signedInPart(names: readonly string[]): string {
  return names.length ? `${listed(names)} signed in` : "No agent signed in";
}
export function signedInNames(show: MachineShow): string[] {
  return show.agents.filter(row => row.installed === true && row.signedIn === true).map(row => AGENT_NAMES[row.id]);
}

type Need = "setup" | "project" | "signin";
/** What is left, in the order a person can do it. A machine without a project has no heartbeat yet, so adding one covers it. */
export function needs(show: MachineShow): Need[] {
  const has = (item: Missing) => show.missing.includes(item);
  const found: Need[] = [];
  if (has("git") || has("tools") || (has("heartbeat") && !has("project"))) found.push("setup");
  if (has("project")) found.push("project");
  if (has("signin")) found.push("signin");
  return found;
}
const NEED_WORDS = { setup: "finish setup", project: "add a project", signin: "sign in an agent" } as const;
const COUNT = ["", "One thing is", "Two things are", "Three things are"];

/** `stopped` is why the last setup on this computer did not finish, whatever the machine says of itself. */
export function missingBox(show: MachineShow, stopped?: string): { title: string; detail: string; action: Need } | null {
  const left = needs(stopped === undefined ? show : { ...show, missing: [...show.missing, "tools"] });
  const first = left[0];
  if (!first) return null;
  const title = `${COUNT[left.length]} left: ${listed(left.map(need => NEED_WORDS[need]))}`;
  if (first === "setup") return { title, detail: `Setup stopped before it finished${stopped ? `: ${sentence(stopped)}` : "."} Finishing it picks up where it stopped.`, action: first };
  if (first === "signin") return { title, detail: "Sign in the agents you want here. One is enough to start.", action: first };
  const signed = signedInNames(show);
  const others = show.agents.filter(row => row.installed === true && row.signedIn !== true).map(row => AGENT_NAMES[row.id]);
  const after = signed.length
    ? `${listed(signed)} ${signed.length === 1 ? "is" : "are"} signed in, so it can start right after that.`
    : "Agents can start here after that.";
  return { title, detail: signed.length && others.length ? `${after} Sign in ${listed(others)} only if you want them here.` : after, action: first };
}
export function blockedLine(show: MachineShow): string {
  const first = needs(show)[0];
  if (first === "project") return "Agents can't start here until it has a project.";
  if (first === "signin") return "Agents can't start here until an agent is signed in.";
  return "Agents can't start here until setup is finished.";
}

export const sentence = (reason: string) => /[.?]$/.test(reason) ? reason : `${reason}.`;

const MiB = 1024 ** 2, GiB = 1024 ** 3;
export function sizeText(bytes: number | null): string {
  if (bytes === null) return "size not known";
  if (bytes >= GiB) return `${(bytes / GiB).toFixed(1)} GB`;
  return `${Math.max(1, Math.round(bytes / MiB))} MB`;
}
/** A total with an unknown part is only a lower bound, and with no known part there is no number. */
export function totalText(sizes: readonly (number | null)[]): string {
  const known = sizes.flatMap(bytes => bytes === null ? [] : [bytes]);
  if (!known.length) return sizeText(null);
  const total = sizeText(known.reduce((sum, bytes) => sum + bytes, 0));
  return known.length < sizes.length ? `at least ${total}` : total;
}

export function machineFacts(show: MachineShow): string {
  const facts = [show.os, show.memory ? `${Math.round(show.memory / GiB)} GB` : null].filter(Boolean);
  return facts.length ? `${facts.join(", ")}.` : "";
}

export function agoText(then: number | string | null | undefined, now = Date.now()): string {
  const at = then ? new Date(then).getTime() : Number.NaN;
  if (Number.isNaN(at)) return "";
  const minutes = Math.floor((now - at) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes === 1) return "a minute ago";
  if (minutes < 60) return `${minutes} minutes ago`;
  const hours = Math.round(minutes / 60);
  if (hours === 1) return "an hour ago";
  if (hours < 48) return `${hours} hours ago`;
  return `${Math.round(hours / 24)} days ago`;
}

/** Projects a test can run in: all but the ones known to be missing. */
export function testProjects(show: MachineShow): string[] {
  return show.projects.filter(row => row.present !== false).map(row => row.project);
}

/** The agent a test starts: one that is signed in, else one whose sign-in could not be confirmed. */
export function testAgent(show: MachineShow): AgentId | undefined {
  const usable = show.agents.filter(row => row.installed === true && row.signedIn !== false);
  return (usable.find(row => row.signedIn === true) ?? usable[0])?.id;
}
