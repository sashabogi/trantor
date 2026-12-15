import { Info } from "lucide-react";
import { Icon as UIIcon } from "../ui/Icon";

export type CrossSessionMessage = { from: string; text: string };

export function parseCrossSessionMessage(text: string): CrossSessionMessage | null {
  const match = /^\s*<cross-session-message((?:\s+[^>]*)?)>([\s\S]*?)<\/cross-session-message>\s*$/i.exec(text);
  if (!match) return null;
  const from = /\bfrom\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(match[1]);
  return {
    from: from?.[1] ?? from?.[2] ?? "",
    text: match[2].trim().replace(/\s+/g, " ") || "Cross-session message",
  };
}

export function SystemMessage({ message }: { message: CrossSessionMessage }) {
  const label = message.from ? `System · ${message.from}` : "System";
  return (
    <div data-system-message role="note" aria-label={`${label}: ${message.text}`} title={`${label}: ${message.text}`}
      className="my-2 truncate text-v2-small text-[var(--v2-muted)]">
      <UIIcon icon={Info} size={14} aria-hidden className="mr-1.5 inline align-[-2px]" />
      <span className="font-medium text-[var(--v2-text-2)]">{label}</span>
      <span> · {message.text}</span>
    </div>
  );
}
