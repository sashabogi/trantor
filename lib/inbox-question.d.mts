export type QuestionState = { state: "open" | "resolved" | "stale" | "excluded"; reason?: string };
export type QuestionMessage = { id: number; ts: number; from: string; to: string; text: string; project?: string; kind?: string; refs?: number[]; re?: number; inboxQuestion?: QuestionState };
export const DISMISSED_TEXT: string;
export function isOperatorQuestion(message: Pick<QuestionMessage, "kind" | "to">): boolean;
export function questionRefs(message: Pick<QuestionMessage, "refs" | "text">): number[];
export function answerTo(message: QuestionMessage, messages: readonly QuestionMessage[]): QuestionMessage | undefined;
export function inboxQuestionState(message: QuestionMessage, messages: readonly QuestionMessage[]): QuestionState;
