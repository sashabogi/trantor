import { Search } from "lucide-react";
import { Icon as UIIcon } from "../../v2/ui/Icon";
import type { SessionScope } from "./sessionsApi";

const SCOPES: Array<{ value: SessionScope; label: string }> = [
  { value: "worktree", label: "Worktree" },
  { value: "project", label: "Project" },
  { value: "all", label: "All" },
];

export function SessionSearchControls({ project, count, scope, setScope, query, setQuery }: {
  project: string; count: number; scope: SessionScope; setScope: (scope: SessionScope) => void;
  query: string; setQuery: (query: string) => void;
}) {
  return (
    <div className="flex shrink-0 flex-col gap-2 px-3 pb-2 pt-2.5">
      <div className="flex items-center gap-2">
        <span className="shrink-0 text-[12.5px] font-semibold">Session history</span>
        <span className="tr-mono min-w-0 flex-1 truncate text-[10.5px] text-tr-muted">{project} · {count.toLocaleString()} sessions</span>
      </div>
      <div className="tr-seg grid grid-cols-3 gap-px [&>button]:justify-center [&>button]:text-[10.5px]">
        {SCOPES.map(item => (
          <button key={item.value} type="button" data-on={scope === item.value} onClick={() => setScope(item.value)}>{item.label}</button>
        ))}
      </div>
      <label className="flex items-center gap-2 rounded-[8px] border border-tr-edge px-2.5 py-[6px] focus-within:border-tr-doing/50">
        <UIIcon icon={Search} size={12} className="shrink-0 text-tr-muted" />
        <input value={query} onChange={event => setQuery(event.target.value)} placeholder="Search sessions…"
          className="min-w-0 flex-1 bg-transparent text-[12px] text-tr-text outline-none placeholder:text-tr-muted/60" />
      </label>
      {scope !== "project" && query.trim() && <div className="text-[10.5px] text-tr-muted">Conversation search is available in Project scope; this scope filters session details.</div>}
    </div>
  );
}
