export type QuestionState = { state: "open" | "resolved" | "stale" | "excluded"; reason?: string };
export type QuestionMessage = { id: number; ts: number; from: string; to: string; text: string; project?: string; kind?: string; refs?: number[]; re?: number };
export type QuestionCard = { id: number; project: string; status: string; history?: { from: string; to: string; ts: number; by?: string }[] };
export function isOperatorQuestion(message: Pick<QuestionMessage, "kind" | "to">): boolean;
export function questionRefs(message: Pick<QuestionMessage, "refs" | "text">): number[];
export function inboxQuestionState(message: QuestionMessage, messages: readonly QuestionMessage[], cards: readonly QuestionCard[], now?: number): QuestionState;
