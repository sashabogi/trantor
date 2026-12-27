import { invoke } from "@tauri-apps/api/core";

export type SessionScope = "worktree" | "project" | "all";
export type SessionHarness = "claude" | "codex" | "opencode" | "kimi";

export type SessionRow = {
  id: string;
  harness: SessionHarness;
  title: string;
  lastMessage: string;
  messageCount: number;
  model: string;
  branch: string;
  updatedAt: number;
  cwd: string;
};

export type TranscriptMessage = { role: "user" | "assistant"; text: string };

export const harnessLabel = (harness: SessionHarness): string => ({
  claude: "Claude",
  codex: "Codex",
  opencode: "OpenCode",
  kimi: "Kimi",
})[harness];

export function sessionAge(updatedAt: number, now = Date.now()): string {
  const seconds = Math.max(0, Math.floor((now - updatedAt) / 1_000));
  if (seconds < 45) return "just now";
  if (seconds < 3_600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3_600)}h ago`;
  if (seconds < 604_800) return `${Math.floor(seconds / 86_400)}d ago`;
  return new Date(updatedAt).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

export function sessionMatches(row: SessionRow, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return [row.title, row.lastMessage, row.harness, row.model, row.branch, row.cwd]
    .some(value => value.toLowerCase().includes(needle));
}

/** A harness store that could not be read: its sessions are missing, everyone else's are listed. */
export type StoreWarning = { store: string; message: string };
export type SessionsListing = { sessions: SessionRow[]; warnings: StoreWarning[] };

/** #13987 drill: the listing carries per-store warnings; a bare array is the older shape. */
export function parseSessionsListing(raw: string): SessionsListing {
  const parsed: SessionRow[] | Partial<SessionsListing> = JSON.parse(raw);
  if (Array.isArray(parsed)) return { sessions: parsed, warnings: [] };
  return { sessions: parsed.sessions ?? [], warnings: parsed.warnings ?? [] };
}

export function storeLabel(store: string): string {
  return store === "claude" || store === "codex" || store === "opencode" || store === "kimi" ? harnessLabel(store) : store;
}

export async function sessionsList(project: string, scope: SessionScope): Promise<SessionsListing> {
  return parseSessionsListing(await invoke<string>("sessions_list", { project, scope }));
}

export async function sessionTranscript(
  project: string,
  row: SessionRow,
): Promise<TranscriptMessage[]> {
  return JSON.parse(await invoke<string>("session_transcript", {
    project,
    harness: row.harness,
    id: row.id,
  }));
}

export type HistoryHit = {
  chat: string;
  turn: number;
  role: "person" | "agent" | "note";
  at: string;
  text: string;
  title: string;
};
export type HistorySearch = {
  hits: HistoryHit[];
  total: number;
  chats: number;
  indexing: boolean;
  done: number;
  of: number;
};

/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type -- SAFETY: This is the CLI JSON boundary. Every field is validated before returning typed search results; malformed rows reject the whole response. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isHistoryHit(value: unknown): value is HistoryHit {
  if (!isRecord(value)) return false;
  return typeof value.chat === "string" && /^(claude|codex|opencode|kimi):[^\s]+$/.test(value.chat)
    && isCount(value.turn) && value.turn > 0
    && (value.role === "person" || value.role === "agent" || value.role === "note")
    && typeof value.at === "string" && Number.isFinite(Date.parse(value.at))
    && typeof value.text === "string" && value.text.trim().length > 0
    && typeof value.title === "string" && value.title.trim().length > 0;
}

export function parseHistorySearch(raw: string): HistorySearch {
  const value: unknown = JSON.parse(raw);
  if (!isRecord(value) || !Array.isArray(value.hits) || !value.hits.every(isHistoryHit)
    || !isCount(value.total) || !isCount(value.chats) || !isCount(value.done)
    || !isCount(value.of) || typeof value.indexing !== "boolean") {
    throw new Error("The conversations could not be searched.");
  }
  return { hits: value.hits, total: value.total, chats: value.chats,
    indexing: value.indexing, done: value.done, of: value.of };
}

/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type */

export async function historySearch(project: string, query: string): Promise<HistorySearch> {
  return parseHistorySearch(await invoke<string>("history_search", { project, query, limit: 50 }));
}

// History counts notes too; only trust a turn offset when its role and text agree.
export function foundMessageIndex(messages: TranscriptMessage[], hit?: HistoryHit): number {
  if (!hit || hit.role === "note") return -1;
  const index = hit.turn - 1;
  const message = messages[index];
  const text = hit.text.replace(/^…|…$/g, "").trim();
  return message && text && message.role === (hit.role === "person" ? "user" : "assistant")
    && message.text.includes(text) ? index : -1;
}
