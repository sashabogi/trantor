// The left nav: search, then the four groups with one line and one icon per page (#13994, #18502).
import type { KeyboardEvent } from "react";
import { Image, ListChecks, ArrowLeftRight, Bell, Blocks, Bookmark, Bot, Eye, EyeOff, Fingerprint, Gauge, GitBranch, Globe, Info, Keyboard, KeyRound, MessageSquare, Network, Search, Server, Settings2, ShieldCheck, Smartphone, Ticket, Users, Waypoints, type LucideIcon } from "lucide-react";
import { Icon } from "../../ui/Icon";
import { NavRow } from "../../ui/NavRow";
import { arrowTarget } from "../../ui/arrowKeys";
import { GROUPS, settingHits, type SectionDef, type SectionId } from "./sections";

const ICONS = {
  live: Eye, general: Settings2, chat: MessageSquare, notifications: Bell, keyboard: Keyboard, accounts: KeyRound, phone: Smartphone, prompts: Bookmark,
  setup: ListChecks, agents: Bot, autonomy: ShieldCheck, tickets: Ticket, seats: Users, sessions: ArrowLeftRight,
  logos: Image, sites: Globe, source: GitBranch, graph: Network, extensions: Blocks,
  hub: Waypoints, machines: Server, identity: Fingerprint, privacy: EyeOff, guardian: Gauge, about: Info,
} satisfies Record<SectionId, LucideIcon>;

export type SettingsNavProps = {
  sections: readonly SectionDef[];
  active: SectionId;
  query: string;
  /** How many machines still need something, once that is known. */
  notReady?: number;
  setupMissing?: number;
  onQuery: (q: string) => void;
  /** key names the one setting that was picked among the search hits. */
  onPick: (id: SectionId, key?: string) => void;
};

/** #14268: Up and Down walk the section list from any section button. */
function walkSections(e: KeyboardEvent<HTMLElement>) {
  if ((e.key !== "ArrowDown" && e.key !== "ArrowUp") || !(e.target instanceof HTMLElement) || !e.target.dataset.section) return;
  const all = [...e.currentTarget.querySelectorAll<HTMLElement>("[data-section]")];
  const to = arrowTarget(e.key, all.indexOf(e.target), all.length, true);
  if (to < 0) return;
  e.preventDefault();
  all[to]?.focus();
}

function Marked({ text, query }: { text: string; query: string }) {
  const word = query.trim().split(/\s+/)[0] ?? "";
  const at = word ? text.toLowerCase().indexOf(word.toLowerCase()) : -1;
  if (at < 0) return <>{text}</>;
  return <>{text.slice(0, at)}<mark className="rounded-sm bg-[var(--v2-accent-soft)] text-[var(--v2-text)]">{text.slice(at, at + word.length)}</mark>{text.slice(at + word.length)}</>;
}

export function SettingsNav({ sections, active, query, notReady = 0, setupMissing = 0, onQuery, onPick }: SettingsNavProps) {
  return (
    <aside aria-label="Settings sections" onKeyDown={walkSections} className="v2-settings-nav flex w-[260px] shrink-0 flex-col overflow-auto border-r border-[var(--v2-edge)] bg-[var(--v2-chrome)]">
      <h1 className="m-0 px-[10px] pt-1 text-v2-heading font-[650]">Settings</h1>
      <div className="relative">
        <Icon icon={Search} size={14} className="pointer-events-none absolute left-[10px] top-1/2 -translate-y-1/2 text-[var(--v2-muted)]" />
        <input id="settings-search" aria-label="Search settings" type="search" placeholder="Search" value={query} onChange={e => onQuery(e.target.value)}
          className="v2-control w-full min-w-0 rounded-lg border border-[var(--v2-edge-2)] bg-[var(--v2-panel-2)] py-1 pl-[32px] pr-2 text-v2-base text-[var(--v2-text)] placeholder:text-[var(--v2-muted)]"
          onKeyDown={e => { if (e.key === "Escape" && query) { e.preventDefault(); onQuery(""); } else if (e.key === "ArrowDown") { e.preventDefault(); document.querySelector<HTMLElement>("[data-section]")?.focus(); } }} />
      </div>
      {GROUPS.map(g => {
        const items = sections.filter(s => s.group === g);
        if (!items.length) return null;
        return (
          <div key={g} role="group" aria-label={g} className="flex flex-col gap-px">
            <div className="px-[10px] pb-1 text-v2-small font-semibold text-[var(--v2-muted)]">{g}</div>
            {items.map(s => <div key={s.id}>
              <NavRow selected={s.id === active} data-section={s.id} title={s.desc} aria-current={s.id === active ? "page" : undefined} onClick={() => onPick(s.id)}
                className="v2-settings-nav-row flex w-full items-center gap-[11px] rounded-lg border-0 text-left text-v2-reading">
                <Icon icon={ICONS[s.id]} />
                <span className="min-w-0 flex-1 truncate">{s.label}</span>
                {s.id === "setup" && setupMissing > 0 && <span data-setup-missing className="v2-settings-nav-count rounded-full px-[7px] text-v2-small font-semibold">{setupMissing}</span>}
                {s.id === "machines" && notReady > 0 && <span data-not-ready title={`${notReady} not ready yet`} aria-label={`${notReady} not ready yet`}
                  className="v2-settings-nav-count rounded-full px-[7px] text-v2-small font-semibold">{notReady}</span>}
              </NavRow>
              {settingHits(s.id, query).map(hit => <button key={hit.key} type="button" data-setting-hit={hit.key} onClick={() => onPick(s.id, hit.key)}
                className="v2-hover block w-full rounded-lg border-0 bg-transparent py-1 pl-[37px] pr-[10px] text-left text-v2-body text-[var(--v2-muted)]"><Marked text={hit.label} query={query} /></button>)}
            </div>)}
          </div>
        );
      })}
      {!sections.length && <p className="m-0 px-[10px] text-v2-body text-[var(--v2-muted)]">No setting matches that search.</p>}
    </aside>
  );
}
