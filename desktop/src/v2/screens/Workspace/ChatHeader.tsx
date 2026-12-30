import { clearConversationTranscript } from "../../../features/chat/conversationTranscript";
import { BrandMark } from "../../../features/fleet/BrandMark";
import { Icon as UIIcon } from "../../ui/Icon";
// One header for the session identity, live controls and workspace actions.
import { useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Clock, GitBranch, MoreHorizontal, Plus } from "lucide-react";
import { brandFor } from "../../../shared/Avatar";
import { StatusLine, type HandoffControl } from "../../chat/StatusLine";
import { brandOfModel } from "../../ui/identity";
import { useOwnMachineId } from "../../ui/useMachineId";
import { Chip } from "../../ui/Chip";
import { Avatar } from "../../ui/Avatar";
import { IconButton } from "../../ui/IconButton";
import { Menu, MenuItem } from "../../ui/Menu";

export type SheetKind = "sessions";

// #13987 drill: the same Tauri command the classic Chat's Hand off button invokes (reason "clicked"); the Rust side writes the recap and the fresh session takes over.
function NewChatMenu({ project }: { project: string }) {
  const [open, setOpen] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const close = () => { setOpen(false); setConfirm(false); };
  const handOff = () => {
    if (!confirm) { setConfirm(true); return; }
    setBusy(true);
    setError(null);
    invoke<string>("handoff_now", { project, reason: "clicked" })
      .then(() => { clearConversationTranscript(project); close(); })
      .catch(e => { setError(String(e)); setConfirm(false); })
      .finally(() => setBusy(false));
  };
  return (
    <span className="relative inline-flex">
      <IconButton label="New chat" title="Start a fresh chat" size={26} aria-haspopup="menu" aria-expanded={open}
        onClick={() => { setOpen(o => !o); setConfirm(false); }}>
        <UIIcon icon={Plus} size={14} aria-hidden />
      </IconButton>
      <Menu open={open} onClose={close} label="New chat" align="right">
        {/* The first pick arms the confirmation in place; the menu closes once the hand off lands. */}
        <MenuItem onSelect={handOff} closeOnSelect={false} busy={busy} title="Writes a recap, opens a fresh session that takes over">
          <span className="flex flex-col">
            <span>{busy ? "Handing off" : confirm ? "Confirm: hand off now" : "Hand off to a fresh session"}</span>
            <span className="text-v2-small text-[var(--v2-muted)]">Writes a recap, opens a fresh session that takes over</span>
          </span>
        </MenuItem>
        {error && <div role="alert" className="px-2 py-1.5 text-v2-body text-[var(--v2-bad)]">{error}</div>}
      </Menu>
    </span>
  );
}

export type ChatHeaderState = {
  /** The session's model: the avatar's brand reads it. The model NAME shows in the composer, not here (#14515). */
  model: string;
  /** Null means the live pane has no detected agent; never substitute a saved choice. */
  agent?: string | null;
  sessionId?: string;
  handoff: HandoffControl | null;
  onBack: (() => void) | null;
  title: string;
  branch: string;
  text: string | null;
  tone: "doing" | "warn" | "ok" | "waiting";
  /** #18959: "Agent messages 5", when there are some. */
  talk?: ReactNode;
};

type HeaderActions = {
  sheet: SheetKind | null; onSheet: (s: SheetKind | null) => void;
  sessionId: string | null; project: string; onBranch: () => void; onClose: () => void;
};

export function ChatHeader({ state, brand, actions }: {
  state: ChatHeaderState; brand?: string; actions?: HeaderActions;
}) {
  const machineId = useOwnMachineId();
  const identity = state.agent === null ? null : state.agent || ((!brand || brand === "orchestrator") ? brandOfModel(state.model) : brand);
  const provider = identity === null ? null : brandFor(identity ?? "orchestrator", undefined, machineId);
  const avatarTitle = provider ? `Orchestrator · ${provider.label === "Claude" ? "Claude Code" : provider.label}` : "Orchestrator";
  const title = state.title.trim() || "New chat";
  return (
    <header aria-label="Chat" className="@container flex min-w-0 shrink-0 items-center gap-1 bg-[var(--v2-raised)] px-3 py-2.5">
      {provider ? (
        <span role="img" aria-label={avatarTitle} title={avatarTitle} className="inline-flex size-6 shrink-0 items-center justify-center rounded-full bg-[var(--v2-raised)] text-[var(--v2-text-2)]">
          <BrandMark brand={provider} size={16} />
        </span>
      ) : <Avatar name="orchestrator" size={22} />}
      <div className="min-w-0 flex-1 basis-24 px-1">
        <div title={title} className="truncate text-v2-base font-semibold text-[var(--v2-text)]">{title}</div>
        {state.text && <div data-testid="chat-status" data-tone={state.tone} style={{ color: state.tone === "doing" ? "var(--v2-working)" : state.tone === "warn" ? "var(--v2-warn)" : state.tone === "waiting" ? "var(--v2-proposal)" : "var(--v2-ok)" }} title={state.text} className="truncate text-v2-small text-[var(--v2-muted)]">{state.text}</div>}
      </div>
      {state.branch && (actions?.onBranch
        ? <button type="button" onClick={actions.onBranch} title="Select this chat's branch under Branches and seats"
            className="flex min-w-0 max-w-28 items-center rounded-md border-0 bg-transparent p-0 text-left text-inherit cursor-pointer focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-[var(--v2-accent)] [&>span]:min-w-0 [&>span]:max-w-full">
            <Chip mono title={`This chat's session works on branch ${state.branch}`} icon={<UIIcon icon={GitBranch} size={12} className="shrink-0" aria-hidden />}><span className="truncate">on {state.branch}</span></Chip>
          </button>
        : <span className="flex min-w-0 max-w-28 [&>span]:min-w-0 [&>span]:max-w-full"><Chip mono title={`This chat's session works on branch ${state.branch}`} icon={<UIIcon icon={GitBranch} size={12} className="shrink-0" aria-hidden />}><span className="truncate">on {state.branch}</span></Chip></span>)}
      {state.talk}
      <StatusLine handoff={state.handoff} onBack={state.onBack} />
      {actions && <HeaderButtons {...actions} />}
    </header>
  );
}

function HeaderButtons({ sheet, onSheet, sessionId, project, onClose }: HeaderActions) {
  const [menu, setMenu] = useState(false);
  const copy = () => { setMenu(false); if (sessionId) void navigator.clipboard?.writeText(sessionId).catch(() => {}); };
  return (
    <div className="flex shrink-0 items-center">
      <NewChatMenu project={project} />
      <IconButton label="Sessions" title="Past Claude sessions" size={26} aria-pressed={sheet === "sessions"} onClick={() => onSheet(sheet === "sessions" ? null : "sessions")}>
        <UIIcon icon={Clock} size={14} aria-hidden />
      </IconButton>
      <span className="relative inline-flex">
        <IconButton label="More" title="More chat actions" size={26} aria-haspopup="menu" aria-expanded={menu} onClick={() => setMenu(m => !m)}>
          <UIIcon icon={MoreHorizontal} size={14} aria-hidden />
        </IconButton>
        <Menu open={menu} onClose={() => setMenu(false)} label="Chat actions" align="right">
          <MenuItem onSelect={copy} disabledReason={sessionId ? null : "No session id is known yet"} title="Copy the session id">Copy session id</MenuItem>
          <MenuItem onSelect={() => { setMenu(false); onClose(); }}>Close chat</MenuItem>
        </Menu>
      </span>
    </div>
  );
}
