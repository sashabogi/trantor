// The Keyboard page: every shortcut in the command registry, grouped, with the session flip binding editable.
import { useMemo, useState } from "react";
import { GROUP_ORDER, useCommands, type Command } from "../../shell/commands";
import { formatShortcut } from "../../shell/shortcuts";
import { DEFAULT_FLIP_SHORTCUT, FLIP_COMMAND, flipShortcutConflict, saveFlipShortcut, useFlipShortcut } from "../../shell/shellCommands";
import { Kbd } from "../../ui/Kbd";
import { rowMatches } from "./sections";

function groupShortcuts(all: Command[]): [string, Command[]][] {
  const groups = new Map<string, Command[]>();
  for (const command of all) if (command.shortcut || command.id === FLIP_COMMAND) groups.set(command.group, [...(groups.get(command.group) ?? []), command]);
  const rank = (name: string) => { const i = GROUP_ORDER.indexOf(name); return i < 0 ? GROUP_ORDER.length : i; };
  return [...groups].sort((a, b) => rank(a[0]) - rank(b[0]));
}

function FlipBinding() {
  const shortcut = useFlipShortcut();
  const [recording, setRecording] = useState(false);
  const [error, setError] = useState("");
  return <div className="flex items-center gap-2">
    <Kbd>{shortcut ? formatShortcut(shortcut) : "Disabled"}</Kbd>
    <button type="button" data-shortcut-recorder={recording ? "" : undefined} aria-label="Rebind Flip Chat/Terminal"
      onClick={() => { setRecording(true); setError(""); }}
      onKeyDown={event => {
        if (!recording) return;
        event.preventDefault(); event.stopPropagation();
        if (event.key === "Escape") { setRecording(false); setError(""); return; }
        if (["Meta", "Control", "Shift", "Alt"].includes(event.key)) return;
        if (!(event.metaKey || event.ctrlKey) || (event.metaKey && event.ctrlKey) || !(event.key.length === 1 && !/[+\s]/.test(event.key))) {
          setError("Use Command or Control with a letter, number or punctuation key."); return;
        }
        const conflict = flipShortcutConflict(event.nativeEvent);
        if (conflict) { setError(conflict); return; }
        saveFlipShortcut(["Mod", ...(event.altKey ? ["Alt"] : []), ...(event.shiftKey ? ["Shift"] : []), event.key.toUpperCase()].join("+"));
        setRecording(false); setError("");
      }}>{recording ? "Press shortcut (Esc cancels)" : "Rebind"}</button>
    <button type="button" disabled={!shortcut} onClick={() => { saveFlipShortcut(""); setRecording(false); setError(""); }}>Disable</button>
    <button type="button" disabled={shortcut === DEFAULT_FLIP_SHORTCUT} onClick={() => { saveFlipShortcut(null); setRecording(false); setError(""); }}>Reset</button>
    {error && <span role="alert">{error}</span>}
  </div>;
}

export function KeyboardPage({ query = "" }: { query?: string }) {
  const all = useCommands();
  const groups = useMemo(() => {
    const every = groupShortcuts(all);
    const hits = every.map(([group, commands]): [string, Command[]] => [group, commands.filter(c => rowMatches(query, group, c.title))])
      .filter(([, commands]) => commands.length > 0);
    // a search that only matched the page itself keeps every shortcut (#14268)
    return hits.length ? hits : every;
  }, [all, query]);
  if (!groups.length) return <p className="text-v2-base text-[var(--v2-muted)]">No shortcuts are registered.</p>;
  return (
    <div className="flex flex-col gap-4">
      <p className="m-0 text-v2-base text-[var(--v2-muted)]">Cmd+K and Cmd+Shift+P open Search and commands with project or global scope. In a terminal, Cmd+K clears the terminal; Cmd+Shift+P opens the palette. Terminal Ctrl shortcuts stay with the shell.</p>
      {groups.map(([group, commands]) => (
        <section key={group} aria-label={group} className="overflow-hidden rounded-xl border border-[var(--v2-edge)] bg-[var(--v2-panel)]">
          <h3 className="m-0 border-b border-[var(--v2-edge)] px-4 py-2 text-v2-small font-medium text-[var(--v2-muted)]">{group}</h3>
          <ul className="m-0 list-none p-0">
            {commands.map(command => (
              <li key={command.id} className="flex items-center justify-between gap-3 border-b border-[var(--v2-edge)] px-4 py-2 text-v2-base last:border-b-0">
                <span>{command.title}</span>
                {command.id === FLIP_COMMAND ? <FlipBinding /> : <Kbd>{formatShortcut(command.shortcut ?? "")}</Kbd>}
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}
