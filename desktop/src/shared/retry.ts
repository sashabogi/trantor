// What a Claude session that cannot reach its API is waiting for, in plain words (#18736). Rust reads it
// from the status line above the session's input box; the Chat, the project row and the seat tile share
// these words.
export type RetryCause = "connection" | "overloaded" | "limit" | "server" | "unknown";
export type Retry = { cause: RetryCause; attempt: number; of: number };

const WAITING = {
  connection: "No connection to Claude.",
  overloaded: "Claude is overloaded.",
  limit: "Claude gets too many requests right now.",
  server: "Claude has a problem on its side.",
  unknown: "Claude does not answer.",
} as const satisfies Record<RetryCause, string>;

const GAVE_UP = {
  connection: "Claude gave up, there was no connection",
  overloaded: "Claude gave up, it was overloaded",
  limit: "Claude gave up, there were too many requests",
  server: "Claude gave up, there was a problem on its side",
  unknown: "Claude gave up, there was no answer",
} as const satisfies Record<RetryCause, string>;

export function retryText(retry: Retry, messagesWait = false): string {
  const line = `${WAITING[retry.cause]} Trying again, ${retry.attempt} of ${retry.of}.`;
  return messagesWait ? `${line} Your messages are kept and go out when it's back.` : line;
}

export const gaveUpText = (cause: RetryCause): string => GAVE_UP[cause];

