import type { Turn } from "./streaming";

export function assistantActivityKey(turns: readonly Turn[]): string {
  for (let index = turns.length - 1; index >= 0; index--) {
    const turn = turns[index];
    if (turn.role !== "assistant") continue;
    const last = turn.blocks[turn.blocks.length - 1];
    return `${index}:${turn.ts ?? ""}:${turn.endTs ?? ""}:${turn.blocks.length}:${last?.text.length ?? 0}`;
  }
  return "";
}
