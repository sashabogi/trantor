// The first card reference is the one relay_ask blocks. The question itself may cite other tickets.
export function askCard(text) {
  return Number(String(text).match(/#(\d{1,7})(?![0-9])/)?.[1] || 0);
}

/// A note that something arrived or how it stands. It leaves the question it names open, whoever sends it.
export const answersNothing = kind => kind === "receipt" || kind === "status";

export function openQuestion(thread) {
  const answered = new Set(thread.filter(row => row.kind === "answer" || (row.kind === "redirect" && row.request)).map(row => row.re));
  return thread.findLast(row => row.from === "agent" && row.kind === "question" && !answered.has(row.id)) ?? null;
}

// Older snapshots cached every crew ask. Keep only explicitly addressed questions and their
// replies, including the opposite direction when a recorder asks for a status update.
export function captureThread(task, messages) {
  const rows = new Map();
  for (const row of task.captureThread ?? []) {
    if (row.kind === "question" ? task.kind === "request" || row.from === "recorder" || row.to === "recorder" :
        rows.has(row.re) || (task.kind === "request" && row.kind === "redirect")) {
      rows.set(row.id, row);
    }
  }
  for (const msg of messages) {
    if (msg.project !== task.project) continue;
    if (msg.kind === "ask") {
      if (msg.to !== "recorder" || askCard(msg.text) !== task.id) continue;
      const text = msg.text.replace(/^❓\s*ask on #\d+:\s*/, "");
      rows.set(msg.id, { id: msg.id, from: "agent", to: msg.to, by: msg.from, kind: "question", text, at: new Date(msg.ts).toISOString() });
    } else if (msg.re && !answersNothing(msg.kind) && !rows.has(msg.id)) {
      const question = rows.get(Number(msg.re));
      if (question?.from !== "agent" || question.kind !== "question") continue;
      rows.set(msg.id, { id: msg.id, from: "operator", by: msg.from, kind: "answer", text: msg.text,
        at: new Date(msg.ts).toISOString(), re: question.id });
    }
  }
  return [...rows.values()].sort((a, b) => a.id - b.id);
}
