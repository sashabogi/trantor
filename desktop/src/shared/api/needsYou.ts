// Signed wire contract from hub/routes/needs-you.mjs. The hub owns selection and counts.
import { type Card, type FileHold, type HubClient, type IntakeTicket, type Message, type Proposal } from "./client";

type Row<K, D, B> = { id: string; kind: K; project: string; from: string; ts: number; title: string;
  answer: { path: string; body: B & { project: string } }; detail: D };
export type ChatRow = Row<"question" | "terminal", { id?: string; title?: string; text?: string; kind?: string; ask?: unknown[] },
  { session: string; toolId: string }>;
export type TryRow = Row<"try", { card: number; id: string; what: string; lookFor: string; build?: string; at: number; by: string },
  { id: number; tryId: string }> & { deferredUntil?: number | null };
export type IntakeRow = Row<"intake", { session: IntakeTicket["session"]; count: number; tickets: IntakeTicket[] },
  { ids: number[] }> & { project: ""; where: "mac" };
export type NeedRow = Row<"ask", Message, { to: string; re: number; from?: string }>
  | Row<"hold", FileHold, { id: number }> | Row<"proposal", Proposal, { id: number }>
  | Row<"approval", { id: number; title: string; text: string; who: string; priority: string }, { id: number }> | ChatRow | IntakeRow;
export type NeedsYouView = { needsYou: NeedRow[]; toTry: TryRow[]; counts: { needsYou: number; toTry: number };
  projects: { project: string; needsYou: number; toTry: number }[] };

type Request = <T, P = never>(method: string, path: string, payload?: P) => Promise<T>;
type TryAnswer = TryRow["answer"]["body"] & { ok: boolean; text: string };
type Deferral = { id: string; timeZone: string; undo: boolean };

// A hub that answers without the lists has none to give, and one bad answer must not take the window down.
function listed(view: Partial<NeedsYouView> | null): NeedsYouView | null {
  const { needsYou, toTry, counts, projects = [] } = view ?? {};
  return Array.isArray(needsYou) && Array.isArray(toTry) && counts ? { needsYou, toTry, counts, projects } : null;
}

/** HubClient supplies its signed transport, including the waiting-for-project-hub guard. */
export function createNeedsYouApi(request: Request) {
  return {
    read: () => request<Partial<NeedsYouView> | null>("GET", "/needs-you").then(listed).catch(error => {
      if (error instanceof Error && /^GET \/needs-you → 404(?:$|:)/.test(error.message)) return null;
      throw error;
    }),
    answer: (row: TryRow, ok: boolean, text: string) => request<{ ok: boolean }, TryAnswer>("POST", "/task/try-answer", { ...row.answer.body, ok, text }),
    defer: (row: TryRow, undo = false) => request<{ ok: boolean; deferredUntil: number | null }, Deferral>("POST", "/needs-you/defer", {
      id: row.id, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, undo,
    }),
  };
}

export const needsYouApi = (client: HubClient) => client.needsYou;

export function approvalCard(row: Extract<NeedRow, { kind: "approval" }>, cards: readonly Card[]): Card {
  return cards.find(c => c.id === row.detail.id) ?? { id: row.detail.id, project: row.project, title: row.title, status: "todo", needsApproval: true };
}
