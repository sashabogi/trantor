// #18959: "Agent messages 5" above the chat: who wrote with this agent, how much, and the switch for this chat.
import { useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import { Icon as UIIcon } from "../../v2/ui/Icon";
import { Menu, MenuItem, MenuSeparator } from "../../v2/ui/Menu";
import type { TalkLayout } from "./talkItems";
import { saveChatTalk } from "./agentTalkPrefs";
import { RoundFace, talkName, TalkTile } from "./TalkFace";

/** Faces beside the words, the other projects first. */
const FACES = 2;

export function AgentTalkMenu({ talk, agents, project, shown }: { talk: TalkLayout; agents: ReadonlyMap<string, string>; project: string; shown: boolean }) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  if (!talk.count) return null;
  return <span className="relative inline-flex shrink-0">
    <button ref={anchor} type="button" aria-haspopup="menu" aria-expanded={open} aria-label={`Agent messages, ${talk.count}${shown ? "" : ", hidden"}`} title="Who wrote with this agent"
      onClick={() => setOpen(value => !value)} data-talk-menu
      className="v2-control inline-flex items-center gap-1.5 rounded-lg border border-[var(--v2-control-edge)] bg-[var(--v2-panel-2)] px-1.5 py-0.5 text-v2-small text-[var(--v2-text)] hover:bg-[var(--v2-raised)]">
      {talk.people.slice(0, FACES).map(({ partner, helper }, i) => <span key={partner} className={i ? "hidden @[560px]:inline-flex" : "inline-flex"}>{helper
        ? <RoundFace session={partner} agent={agents.get(partner)} size={20} />
        : <TalkTile session={partner} agent={agents.get(partner)} size={20} />}</span>)}
      <span className="hidden @[560px]:inline">Agent messages</span>
      <span className="text-[var(--v2-text-2)]">{talk.count}</span>
      <UIIcon icon={ChevronDown} size={12} aria-hidden />
    </button>
    <Menu open={open} onClose={() => setOpen(false)} label="Agent messages" align="right" anchorRef={anchor} className="max-w-[320px]">
      <div role="presentation" className="flex flex-col gap-1.5 px-2 py-1.5">
        {talk.people.map(({ partner, helper, count }) => <div key={partner} data-talk-person={partner} className="flex min-w-0 items-center gap-2.5 text-v2-body">
          <span className="inline-flex w-9 shrink-0">{helper ? <RoundFace session={partner} agent={agents.get(partner)} size={24} /> : <TalkTile session={partner} agent={agents.get(partner)} size={24} />}</span>
          <span className="min-w-0 flex-1 truncate">{helper ? partner.slice(0, partner.indexOf(":")) : talkName(partner)}</span>
          {helper && <span className="shrink-0 text-v2-small text-[var(--v2-text-2)]">helper</span>}
          <span className="shrink-0 text-[var(--v2-text-2)]">{count}</span>
        </div>)}
      </div>
      <MenuSeparator />
      <MenuItem kind="checkbox" checked={shown} closeOnSelect={false} onSelect={() => saveChatTalk(project, !shown)}>Show in this chat</MenuItem>
    </Menu>
  </span>;
}
