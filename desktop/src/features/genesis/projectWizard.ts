import { slugProjectName, projectTarget } from "./genesis";
export type StartPath = "new" | "folder" | "clone";
export type Inspection = {
  folder: string; name: string; exists: boolean; isFolder: boolean; empty: boolean;
  git: "none" | "no-commit" | "ready"; project: string | null; nameTaken: string | null;
  big: { path: string; bytes: number; patterns: string[]; partial: boolean }[];
  restBytes: number; files: { path: string; bytes: number }[]; sensitive: string[]; incomplete: boolean;
};
export type Progress = { project: string; step: "git" | "version" | "project" | "agent"; state: "running" | "done" | "skipped" | "failed"; detail?: string };
type WizardDraft = {
  name: string; nameEdited: boolean; folder: string; folderEdited: boolean;
  source: string; inspection: Inspection | null; message: string; files: string[];
  review: boolean; leaveOut: string[]; permissions: "ask" | "bypass";
};
export type WizardState = WizardDraft & {
  root: string; step: 1 | 2 | 3 | 4; path: StartPath; inspecting: boolean; error: string | null;
  drafts: Partial<Record<StartPath, WizardDraft>>;
  phase: "editing" | "creating" | "waking" | "failed"; project: string | null;
  progress: Partial<Record<Progress["step"], Progress>>;
};
const emptyDraft = (): WizardDraft => ({
  name: "", nameEdited: false, folder: "", folderEdited: false, source: "", inspection: null,
  message: "", files: [], review: false, leaveOut: [], permissions: "ask",
});
function draftOf(s: WizardState): WizardDraft {
  const { name, nameEdited, folder, folderEdited, source, inspection, message, files, review, leaveOut, permissions } = s;
  return { name, nameEdited, folder, folderEdited, source, inspection, message, files, review, leaveOut, permissions };
}
export const initialWizard = (root: string): WizardState => ({
  ...emptyDraft(), root, step: 1, path: "new", drafts: {}, inspecting: false,
  error: null, phase: "editing", project: null, progress: {},
});
export function hasEntries(s: WizardState): boolean {
  const entered = (draft: WizardDraft) => !!(draft.name || draft.folder || draft.source || draft.message || draft.files.length || draft.review || draft.permissions !== "ask");
  return entered(s) || Object.entries(s.drafts).some(([path, draft]) => path !== s.path && entered(draft));
}
export function attachmentLabel(folder: string, path: string): string {
  const prefix = `${folder.replace(/\/+$/, "")}/`;
  return path.startsWith(prefix) ? path.slice(prefix.length) : path.split("/").pop() || path;
}
export type WizardAction =
  | { type: "path"; path: StartPath }
  | { type: "name" | "folder" | "source" | "message"; value: string }
  | { type: "inspecting"; folder: string }
  | { type: "inspected"; requested: string; report: Inspection }
  | { type: "error"; message: string | null }
  | { type: "file"; path: string }
  | { type: "leaveOut"; patterns: string[]; checked: boolean }
  | { type: "review"; value: boolean }
  | { type: "permissions"; value: "ask" | "bypass" }
  | { type: "next" | "back" | "start" }
  | { type: "made"; project: string }
  | { type: "progress"; event: Progress }
  | { type: "failed"; message: string };
export function wizardReducer(s: WizardState, a: WizardAction): WizardState {
  switch (a.type) {
    case "path": return a.path === s.path ? { ...s, step: 2, error: null } : {
      ...s, ...(s.drafts[a.path] ?? emptyDraft()), step: 2, path: a.path, inspecting: false, error: null,
      drafts: { ...s.drafts, [s.path]: draftOf(s) },
    };
    case "name": return { ...s, name: a.value, nameEdited: true, folder: s.folderEdited || s.path === "folder" ? s.folder : projectTarget(s.root, slugProjectName(a.value)) };
    case "folder": return { ...s, folder: a.value, folderEdited: true, inspection: null, inspecting: false, error: null, files: [] };
    case "source": {
      const name = s.nameEdited ? s.name : slugProjectName(a.value.trim().split(/[/:]/).pop()?.replace(/\.git$/, "") ?? "");
      return { ...s, source: a.value, name, folder: s.folderEdited ? s.folder : projectTarget(s.root, name) };
    }
    case "message": return { ...s, message: a.value };
    case "inspecting": return s.path === "folder" && a.folder === s.folder ? { ...s, inspecting: true, error: null } : s;
    case "inspected": return s.path !== "folder" || a.requested !== s.folder ? s : {
      ...s, inspecting: false, inspection: a.report, folder: a.report.folder,
      name: s.nameEdited ? s.name : a.report.name, leaveOut: a.report.big.flatMap(b => b.patterns), error: null,
    };
    case "error": return { ...s, error: a.message, inspecting: false };
    case "file": return { ...s, files: s.files.includes(a.path) ? s.files.filter(f => f !== a.path) : [...s.files, a.path] };
    case "leaveOut": return { ...s, leaveOut: a.checked ? [...new Set([...s.leaveOut, ...a.patterns])] : s.leaveOut.filter(p => !a.patterns.includes(p)) };
    case "review": return { ...s, review: a.value };
    case "permissions": return { ...s, permissions: a.value };
    case "next": return canContinue(s) ? { ...s, step: s.step === 1 ? 2 : s.step === 2 ? 3 : 4, error: null } : s;
    case "back":
      if (s.project || (s.phase !== "editing" && s.phase !== "failed")) return s;
      if (s.phase === "failed") return { ...s, phase: "editing", step: 2, progress: {}, error: null };
      return { ...s, step: s.step === 4 ? 3 : s.step === 3 ? 2 : 1, error: null };
    case "start": return { ...s, phase: s.project ? "waking" : "creating", error: null, progress: Object.fromEntries(Object.entries(s.progress).filter(([, p]) => p.state === "done" || p.state === "skipped")) };
    case "made": return { ...s, project: a.project, phase: "waking", progress: { ...s.progress, project: { project: a.project, step: "project", state: "done" } } };
    case "progress": return a.event.project !== (s.project ?? slugProjectName(s.name)) ? s : { ...s, progress: { ...s.progress, [a.event.step]: a.event } };
    case "failed": return { ...s, phase: "failed", error: a.message };
  }
}
export function canContinue(s: WizardState): boolean {
  if (s.phase !== "editing" || s.inspecting) return false;
  if (s.step === 1) return false;
  if (s.step === 3) return !s.review || !!s.message.trim() || s.files.length > 0;
  if (s.step === 4) return true;
  if (!slugProjectName(s.name) || !s.folder.startsWith("/") || (s.path === "clone" && !s.source.trim())) return false;
  if (s.path !== "folder") return true;
  const i = s.inspection;
  return !!i && i.exists && i.isFolder && !i.project && !(i.nameTaken && slugProjectName(s.name) === i.name);
}
export function bytes(n: number): string {
  if (n >= 1e9) return `${Number((n / 1e9).toFixed(1))} GB`;
  if (n >= 1e6) return `${Math.round(n / 1e6)} MB`;
  if (n >= 1e3) return `${Math.round(n / 1e3)} KB`;
  return `${n} B`;
}
export function leftOutBytes(s: WizardState): number {
  return s.inspection?.big.filter(b => b.patterns.every(p => s.leaveOut.includes(p))).reduce((sum, b) => sum + b.bytes, 0) ?? 0;
}
export function includedBytes(s: WizardState): number {
  return (s.inspection?.restBytes ?? 0) + (s.inspection?.big.reduce((sum, b) => sum + b.bytes, 0) ?? 0) - leftOutBytes(s);
}
export function wakeMode(s: WizardState): "review" | "message" | "wait" {
  return s.review ? "review" : s.message.trim() || s.files.length ? "message" : "wait";
}
export function whatHappens(s: WizardState): string {
  const name = slugProjectName(s.name);
  let start = `Trantor makes an empty project called ${name} on this Mac.`;
  if (s.path === "clone") {
    let host = "your Git address";
    try { host = new URL(s.source).hostname || host; } catch { host = s.source.match(/^[^@]+@([^:]+):/)?.[1] ?? host; }
    start = `Trantor copies the project from ${host} to this Mac and adds it to your projects.`;
  }
  if (s.path === "folder") start = s.inspection?.git === "ready"
    ? `Trantor adds ${name} to your projects.`
    : `Trantor ${s.inspection?.git === "no-commit" ? "saves the first version of" : "turns"} ${name}${s.inspection?.git === "no-commit" ? "" : " into a Git repository"} on this Mac${leftOutBytes(s) ? `, without the ${bytes(leftOutBytes(s))} you left out` : ""}, and adds it to your projects.`;
  const files = s.files.map(p => attachmentLabel(s.folder, p)).join(", ");
  const mode = wakeMode(s);
  const next = mode === "review" ? "Then the crew reviews your brief before work starts. It is saved as docs/PRD.md."
    : mode === "wait" ? "Then the agent starts and waits for you in Chat."
    : `Then the agent starts with ${s.message.trim() ? `your message${files ? ` and ${files}` : ""}` : files}.`;
  if (mode === "message") return `${start} ${next.slice(0, -1)}${s.permissions === "ask" ? ", and asks you before each step." : ", and acts without asking."}`;
  return `${start} ${next} ${s.permissions === "ask" ? "The agents ask you before each step." : "The agents act without asking."}`;
}
