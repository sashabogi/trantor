import { useState } from "react";
import { SendHorizontal } from "lucide-react";
import { Icon } from "../../v2/ui/Icon";
import { IconButton } from "../../v2/ui/IconButton";
import type { MapIndex } from "./model";

/** The question with what the person was looking at, so the project's agent knows what "this" is. */
export function askText(index: MapIndex, id: string | null, question: string): string {
  const part = id === null ? undefined : index.part.get(id);
  if (!part) return `On the project map: ${question.trim()}`;
  const paths = (index.filesOf.get(part.id) ?? []).slice(0, 5).map(f => f.path);
  return `About the part "${part.name}" on the project map${paths.length ? ` (${paths.join(", ")}${(part.files ?? 0) > paths.length ? " and more" : ""})` : ""}: ${question.trim()}`;
}
/** The questions alone, for a place too small for the part and its files. */
export const questionOnly = (text: string) => text.replace(/^(?:About the part "[^\n]*?" on the project map(?: \([^\n]*?\))?|On the project map): /gm, "");

export function MapAsk({ index, about, ask }: { index: MapIndex; about: string | null; ask: (text: string) => void }) {
  const [question, setQuestion] = useState(""), name = about === null ? "this project" : index.part.get(about)?.name ?? "this project";
  return <form className="pmap-ask" onSubmit={e => { e.preventDefault(); if (question.trim()) { ask(askText(index, about, question)); setQuestion(""); } }}>
    <input type="text" value={question} onChange={e => setQuestion(e.target.value)} placeholder={`Ask about ${name}`} aria-label={`Ask about ${name}`} />
    <IconButton type="submit" label="Ask in the chat" title="Ask in this project's chat" disabled={!question.trim()}><Icon icon={SendHorizontal} size={14} /></IconButton>
  </form>;
}
