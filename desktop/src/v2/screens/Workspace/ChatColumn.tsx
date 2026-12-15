import { Icon as UIIcon } from "../../ui/Icon";
// The chat column's frame: a drag handle on its left edge, and a thin rail when it is closed (#13987 drill).
// #14241: the handle is the shared Splitter; #14618: the shared SideColumn frame, a drawer in narrow windows.
import type { ReactNode } from "react";
import { MessageCircle } from "lucide-react";
import { RAIL } from "../../ui/layoutAllocator";
import { SideColumn, type ColumnFrame } from "./SideColumn";

const LABELS = { rail: "Chat rail", column: "Chat column", drawer: "Chat drawer", resize: "Resize chat", expand: "Open chat", expandTitle: "Open chat" };

export function ChatColumn({ frame, children }: { frame: ColumnFrame; children: ReactNode }) {
  return (
    <SideColumn frame={frame} side="right" railWidth={RAIL.chat} labels={LABELS} icon={<UIIcon icon={MessageCircle} size={16} aria-hidden />}>
      <div data-chat-drop-target className="flex min-h-0 min-w-0 flex-1 flex-col">
        {children}
      </div>
    </SideColumn>
  );
}
