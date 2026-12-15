import { Button } from "./Button";
import { Icon as UIIcon } from "./Icon";
// The chip row above the composer controls (#13984 drill). Thumbnails come from the same attachment_info
// command the classic chips use; classic's ChipThumb is not exported, so this is the minimal equivalent.
import { useEffect, useState } from "react";
import { FileText, Image as ImageIcon, X } from "lucide-react";
import { IconButton } from "./IconButton";
import { attachmentInfo } from "../../shared/api/client";
import { formatBytes, type AttachmentChip } from "../../features/chat/attachments";

function Thumb({ path }: { path: string }) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    void attachmentInfo(path).then(info => { if (alive) setSrc(info?.thumb ?? null); });
    return () => { alive = false; };
  }, [path]);
  if (!src) return <span className="flex h-6 w-6 items-center justify-center text-[var(--v2-muted)]"><UIIcon icon={ImageIcon} size={14} aria-hidden /></span>;
  return <img src={src} alt="" draggable={false} onError={() => setSrc(null)} className="h-6 w-6 rounded-sm object-cover" />;
}

export function AttachmentRow({ chips, onRemove, onAnnotate }: { chips: AttachmentChip[]; onRemove: (id: string) => void; onAnnotate?: (chip: AttachmentChip) => void }) {
  if (!chips.length) return null;
  return (
    <div data-testid="attachment-row" className="flex flex-nowrap items-center gap-1.5 overflow-x-auto">
      {chips.map(c => (
        <div key={c.id} data-chip title={c.path}
          className="flex shrink-0 items-center gap-1 rounded-lg border border-[var(--v2-edge-2)] bg-[var(--v2-raised)] p-1">
          {c.kind === "image"
            ? <Thumb path={c.path} />
            : <span className="flex h-6 w-6 items-center justify-center text-[var(--v2-muted)]"><UIIcon icon={FileText} size={14} aria-hidden /></span>}
          {c.kind === "image" && onAnnotate && <Button size="sm" variant="quiet" onClick={() => onAnnotate(c)} title={`Add numbered pins to ${c.name}`}>Add pins</Button>}
          {c.size !== null && <span className="text-v2-micro leading-none text-[var(--v2-muted)]">{formatBytes(c.size)}</span>}
          <IconButton label={`Remove ${c.name}`} title={`Remove ${c.name}`} size={24} onClick={() => onRemove(c.id)}><UIIcon icon={X} size={16} aria-hidden /></IconButton>
        </div>
      ))}
    </div>
  );
}
