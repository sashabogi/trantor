// The first card reference is the one relay_ask blocks. The question itself may cite other tickets.
export function askCard(text) {
  return Number(String(text).match(/#(\d{1,7})(?![0-9])/)?.[1] || 0);
}

export function openQuestion(thread) {
  const answered = new Set(thread.filter(row => row.kind === "answer").map(row => row.re));
  return thread.findLast(row => row.from === "agent" && row.kind === "question" && !answered.has(row.id)) ?? null;
}

// Keep the conversation on the card beyond the rolling bus window. Merge live messages for
// pre-upgrade asks and for seat transfers, which change the asker without changing the bus id.
export function captureThread(task, messages) {
  const rows = new Map((task.captureThread ?? []).map(row => [row.id, row]));
  for (const msg of messages) {
    if (msg.project !== task.project) continue;
    if (msg.kind === "ask") {
      if (askCard(msg.text) !== task.id) continue;
      const text = msg.text.replace(/^❓\s*ask on #\d+:\s*/, "");
      rows.set(msg.id, { id: msg.id, from: "agent", by: msg.from, kind: "question", text, at: new Date(msg.ts).toISOString() });
    } else if (msg.re && !rows.has(msg.id)) {
      const question = rows.get(Number(msg.re));
      if (question?.from !== "agent" || question.kind !== "question" || msg.to !== question.by || msg.kind === "status" || msg.kind === "receipt") continue;
      rows.set(msg.id, { id: msg.id, from: "operator", by: msg.from, kind: "answer", text: msg.text,
        at: new Date(msg.ts).toISOString(), re: question.id });
    }
  }
  return [...rows.values()].sort((a, b) => a.id - b.id);
}
