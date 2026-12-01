export type ReviewMessage = { scope: string; name: string; files: number };
const messages = new Map<string, ReviewMessage>();
export function queueReviewMessage(project: string, message: ReviewMessage) { messages.set(project, message); }
export function peekReviewMessage(project: string) { return messages.get(project); }
export function takeReviewMessage(project: string) {
  const message = messages.get(project);
  messages.delete(project);
  return message;
}
