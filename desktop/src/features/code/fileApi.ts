// The project's files, one directory level at a time. Lazy on purpose: a repo the size of
// crm-platform costs only what the operator actually expands.
import { invoke } from "@tauri-apps/api/core";

export type FileEntry = {
  name: string;
  /** path relative to the project root — the key for asking for this folder's children */
  path: string;
  dir: boolean;
  /** git's porcelain code, trimmed. "" when unchanged. */
  status: string;
  /** +N/−N vs HEAD (numstat) — the row's change-size chip. Absent for untracked and binary
   *  files: git counts neither, and a fake zero would read as "known small" (#5811). */
  // Option<u32> on the Rust side: absent OR null both mean "git counted nothing here"
  plus?: number | null;
  minus?: number | null;
};

/** `seat` picks WHICH copy: undefined = the project checkout, otherwise that seat's worktree.
 *  The two genuinely differ — a seat's worktree carries work the checkout has never seen — so the
 *  caller always says which one it means. */
export async function projectFiles(project: string, sub?: string, seat?: string): Promise<FileEntry[]> {
  return JSON.parse(await invoke<string>("project_files", { project, sub: sub ?? null, seat: seat ?? null }));
}

export type FileBody = { text: string; truncated: boolean; bytes: number };

export async function readFile(project: string, path: string, seat?: string): Promise<FileBody> {
  return JSON.parse(await invoke<string>("read_file", { project, path, seat: seat ?? null }));
}

// #14268: callers can request one side; older viewers retain the combined HEAD diff.
export async function fileDiff(project: string, path: string, seat?: string, side?: "staged" | "unstaged"): Promise<string> {
  return invoke<string>("file_diff", { project, path, seat: seat ?? null, side: side ?? null });
}

type FileWriteArgs = { project: string; path: string; seat: string | null; text: string; expectedText?: string };

/** Save an edit, PLAINLY: a file write and nothing else (#5809). No staging, no commit — dirty
 *  work stays visible in the Changes view until an explicit stage/commit, which is Orca's save
 *  anatomy (RESEARCH-orca-renderer.md §6.2) and keeps the authorship record an honest act rather
 *  than a side effect of a keystroke. */
export async function writePlain(project: string, path: string, seat: string | undefined, text: string, expectedText?: string): Promise<void> {
  const args: FileWriteArgs = { project, path, seat: seat ?? null, text };
  if (expectedText !== undefined) args.expectedText = expectedText;
  await invoke("file_write_plain", args);
}

/** This file as HEAD has it, or "" when git has never seen it (the whole file is new).
 *  A real side-by-side diff needs the two DOCUMENTS; a unified patch is a description of the
 *  change, and rendering that as text is not something you can read code in. */
export async function readFileAtHead(project: string, path: string, seat?: string): Promise<string> {
  return invoke<string>("read_file_at_head", { project, path, seat: seat ?? null });
}

/** Create a new file at `path` with `text`. Parent directories are created
 *  automatically. #14639: in the project checkout the disk write is the whole op — the file
 *  waits untracked in Changes; a seat worktree commits it. Returns that commit's sha, or "". */
export async function createFile(project: string, path: string, seat: string | undefined, text: string): Promise<string> {
  return invoke<string>("create_file", { project, path, seat: seat ?? null, text });
}

/** Delete the file at `path`. #14639: the project checkout removes it from disk only (the
 *  deletion waits in Changes); a seat worktree commits it. Returns that commit's sha, or "". */
export async function deleteFile(project: string, path: string, seat: string | undefined): Promise<string> {
  return invoke<string>("delete_file", { project, path, seat: seat ?? null });
}

/** Rename (move) a file from `oldPath` to `newPath`. #14639: the project checkout renames on
 *  disk only (both sides wait in Changes); a seat worktree commits it. Returns the sha, or "". */
export async function renameFile(project: string, oldPath: string, newPath: string, seat: string | undefined): Promise<string> {
  return invoke<string>("rename_file", { project, oldPath, newPath, seat: seat ?? null });
}

/** Guard a path so it cannot escape the project root. Returns true when the
 *  path is safe (relative, no `..` traversal, no absolute path). */
export function safePath(path: string): boolean {
  return !path.includes("..") && !path.startsWith("/");
}

/** Paths matching a query, for the composer's @-reference menu. Bounded in Rust on depth and
 *  count, because this runs on every keystroke. */
export async function searchFiles(project: string, query: string, seat?: string): Promise<string[]> {
  return JSON.parse(await invoke<string>("search_files", { project, query, seat: seat ?? null }));
}

/** #6104 — a dirty draft, persisted under ~/.agent-bus/drafts/<project>/ so an app exit can never
 *  lose it. The write is fire-and-forget in the view (a persistence failure must not break the
 *  edit it records), so none of these ever throw into a render. */
export async function draftPersist(project: string, path: string, seat: string | undefined, text: string): Promise<void> {
  try { await invoke("draft_persist", { project, path, seat: seat ?? null, text }); } catch { /* the edit outlives a failed persist */ }
}

/** The draft the last exit left for this file, or null when there is none. */
export async function draftLoad(project: string, path: string, seat: string | undefined): Promise<string | null> {
  try {
    const text = await invoke<string>("draft_load", { project, path, seat: seat ?? null });
    return text === "" ? null : text;
  } catch { return null; }
}

/** Retire a persisted draft once the work is saved (or undone back to the disk). */
export async function draftForget(project: string, path: string, seat: string | undefined): Promise<void> {
  try { await invoke("draft_forget", { project, path, seat: seat ?? null }); } catch { /* absent is the goal */ }
}
