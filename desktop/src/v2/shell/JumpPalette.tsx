import { Icon as UIIcon } from "../ui/Icon";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Search, Sparkles } from "lucide-react";
import { filterSavedPrompts, useSavedPrompts, type SavedPrompt } from "../../features/chat/savedPrompts";
import { localSessions, type Card, type FileHold, type HubClient, type Message, type Peer, type Proposal } from "../../shared/api/client";
import { addressedToMe } from "../../features/inbox/needsYou";
import { onAttentionSeenChange, seatSeenAt, type Attention } from "../../shared/attention";
import { onSeenChange } from "../../shared/seen";
import { useMachineNames } from "../../features/machines/MachineName";
import { Dialog } from "../ui/Dialog";
import { Kbd } from "../ui/Kbd";
import { NOTE, ROW, rowTone } from "../ui/QuickOpen/Picker";
import { useOwnMachineId } from "../ui/useMachineId";
import { useTypeAhead } from "../ui/useTypeAhead";
import { buildJumpRows, filterJumpRows, formatJumpAge, type JumpSeatRow } from "./jumpPaletteModel";
import { openWorkspaceSeat } from "./seatIntent";
import { formatShortcut, isJumpPaletteInput, isTextInput, jumpDigitOf } from "./shortcuts";

const ATTENTION_LABEL = {
  "needs-you": "Needs you",
  done: "Done",
  working: "Working",
  idle: "Idle",
} satisfies Record<Attention["rank"], string>;

function attentionDotStyle(attention: Attention) {
  if (attention.rank === "needs-you") {
    const color = attention.reason === "failed-turn" ? "var(--v2-bad)" : "var(--v2-warn)";
    return { className: "", style: { background: color } };
  }
  if (attention.rank === "done") {
    return { className: "", style: { background: "var(--v2-ok)" } };
  }
  if (attention.rank === "working") {
    return { className: "v2-pulse", style: { background: "var(--v2-working)" } };
  }
  return { className: "", style: { background: "transparent", boxShadow: "inset 0 0 0 1px var(--v2-faint)" } };
}

export type JumpPaletteProps = {
  client?: HubClient;
  orchestratorStates?: Readonly<Record<string, string>>;
  activeProject?: string;
  onJump?: (row: JumpSeatRow) => void;
  onRunPrompt?: (prompt: SavedPrompt) => void;
  onClose: () => void;
  rows?: readonly JumpSeatRow[];
  prNumbers?: Readonly<Record<string, number>>;
  now?: number;
};

type FleetSnapshot = {
  peers: Peer[];
  holds: FileHold[];
  proposals: Proposal[];
  messages: Message[];
  cards: Card[];
  orchestratorLastSeen: Record<string, number>;
};

type PaletteEntry = { kind: "seat"; row: JumpSeatRow } | { kind: "prompt"; prompt: SavedPrompt };

const EMPTY_SNAPSHOT: FleetSnapshot = {
  peers: [],
  holds: [],
  proposals: [],
  messages: [],
  cards: [],
  orchestratorLastSeen: {},
};

export function JumpPalette({
  client,
  orchestratorStates,
  activeProject,
  onJump,
  onRunPrompt,
  onClose,
  rows: overrideRows,
  prNumbers,
  now: fixedNow,
}: JumpPaletteProps) {
  const listId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const ownMachine = useOwnMachineId();
  const machineName = useMachineNames();
  const [query, setQuery] = useState("");
  const [sel, setSel] = useState(0);
  const [snapshot, setSnapshot] = useState<FleetSnapshot>(EMPTY_SNAPSHOT);
  const [loading, setLoading] = useState(() => !overrideRows && Boolean(client));
  const [seenTick, setSeenTick] = useState(0);
  const [liveNow, setLiveNow] = useState(() => fixedNow ?? Date.now());
  const clockNow = fixedNow ?? liveNow;
  const savedPrompts = useSavedPrompts();

  useTypeAhead(inputRef);

  useEffect(() => {
    if (fixedNow !== undefined) return;
    const t = setInterval(() => setLiveNow(Date.now()), 15_000);
    return () => clearInterval(t);
  }, [fixedNow]);

  useEffect(() => {
    const bump = () => setSeenTick(n => n + 1);
    const offSeen = onSeenChange(bump);
    const offAtt = onAttentionSeenChange(bump);
    return () => { offSeen(); offAtt(); };
  }, []);

  useEffect(() => {
    if (overrideRows || !client) {
      setLoading(false);
      return;
    }
    let alive = true;
    setLoading(true);
    void (async () => {
      const [peers, holds, proposals, cards, sessions, messages] = await Promise.all([
        client.peers().catch(() => []),
        client.holds().then(r => r.holds ?? []).catch(() => []),
        client.proposals({ status: "pending" }).then(r => r.proposals ?? []).catch(() => []),
        client.tasks().catch(() => []),
        localSessions().catch(() => []),
        (async () => {
          try {
            const me = await invoke<string>("identity_name", { base: client.baseUrl });
            if (!me?.trim()) return [];
            const mail = await client.inbox(me);
            return (mail.messages ?? []).filter(m => addressedToMe(m, me));
          } catch {
            return [];
          }
        })(),
      ]);
      if (!alive) return;
      const orchestratorLastSeen: Record<string, number> = {};
      for (const s of sessions) {
        if (s.project && s.lastTurnMs && s.lastTurnMs > 0) {
          orchestratorLastSeen[s.project] = Math.max(orchestratorLastSeen[s.project] ?? 0, s.lastTurnMs);
        }
      }
      setSnapshot({ peers, holds, proposals, messages, cards, orchestratorLastSeen });
      setLoading(false);
    })();
    return () => { alive = false; };
  }, [client, overrideRows]);

  const allRows = useMemo<readonly JumpSeatRow[]>(() => {
    if (overrideRows) return overrideRows;
    return buildJumpRows({
      peers: snapshot.peers,
      holds: snapshot.holds,
      proposals: snapshot.proposals,
      messages: snapshot.messages,
      cards: snapshot.cards,
      orchestratorStates,
      orchestratorLastSeen: snapshot.orchestratorLastSeen,
      ownMachine,
      machineName,
      prNumbers,
      seenAt: seatSeenAt,
      now: clockNow,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- seenTick re-evaluates seen state
  }, [overrideRows, snapshot, orchestratorStates, ownMachine, machineName, prNumbers, clockNow, seenTick]);

  const filteredSeats = useMemo(() => filterJumpRows(allRows, query), [allRows, query]);
  const filteredPrompts = useMemo(() => activeProject && onRunPrompt ? filterSavedPrompts(savedPrompts, query) : [], [activeProject, onRunPrompt, savedPrompts, query]);
  const entries = useMemo<readonly PaletteEntry[]>(() => [
    ...filteredPrompts.map(prompt => ({ kind: "prompt", prompt }) as const),
    ...filteredSeats.map(row => ({ kind: "seat", row }) as const),
  ], [filteredPrompts, filteredSeats]);
  const selected = Math.min(sel, Math.max(0, entries.length - 1));

  useEffect(() => { setSel(0); }, [query]);
  useEffect(() => {
    document.getElementById(`${listId}-${selected}`)?.scrollIntoView?.({ block: "nearest" });
  }, [listId, selected]);

  const activate = useCallback((entry: PaletteEntry) => {
    onClose();
    if (entry.kind === "prompt") { onRunPrompt?.(entry.prompt); return; }
    const { row } = entry;
    if (row.project && row.seatKey) openWorkspaceSeat(row.project, row.seatKey);
    onJump?.(row);
  }, [onClose, onJump, onRunPrompt]);

  const entriesRef = useRef(entries);
  entriesRef.current = entries;
  const activateRef = useRef(activate);
  activateRef.current = activate;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return;
      if (isTextInput(e.target) && !isJumpPaletteInput(e.target)) return;
      const digit = jumpDigitOf(e);
      if (digit == null) return;
      e.preventDefault();
      e.stopPropagation();
      const target = entriesRef.current[digit - 1];
      if (target) activateRef.current(target);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  const onInputKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (entries.length > 0) setSel(s => Math.min(s + 1, entries.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (entries.length > 0) setSel(s => Math.max(s - 1, 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const picked = entries[selected];
      if (picked) activate(picked);
    } else if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    }
  };

  return (
    <Dialog title="Jump or run a prompt" size="wide" onClose={onClose} initialFocusRef={inputRef} data-jump-palette>
      <label className="flex items-center gap-2 rounded-md border border-[var(--v2-control-edge)] bg-[var(--v2-panel)] px-3 py-2">
        <UIIcon icon={Search} size={16} aria-hidden className="shrink-0 text-[var(--v2-muted)]" />
        <span className="sr-only">Filter seats, sessions and saved prompts</span>
        <input
          ref={inputRef}
          data-jump-palette-input
          type="text"
          value={query}
          onChange={e => setQuery(e.target.value)}
          onKeyDown={onInputKeyDown}
          role="combobox"
          aria-label="Jump to seat or run a saved prompt"
          aria-expanded="true"
          aria-controls={listId}
          aria-activedescendant={entries.length ? `${listId}-${selected}` : undefined}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          placeholder="Seat, project, #card, PR or saved prompt"
          className="min-w-0 flex-1 border-0 bg-transparent text-v2-base text-[var(--v2-text)] outline-none placeholder:text-[var(--v2-muted)]"
        />
        <Kbd>esc</Kbd>
      </label>
      <div id={listId} role="listbox" aria-label="Seats, sessions and saved prompts" className="mt-2 max-h-[52vh] overflow-y-auto py-1">
        {loading && allRows.length === 0 ? (
          <div role="status" className={NOTE}>Reading seats…</div>
        ) : entries.length === 0 ? (
          <div role="status" data-jump-empty className={NOTE}>{savedPrompts.length ? "No seat or saved prompt matches" : "No seat matches"}</div>
        ) : (
          entries.map((entry, i) => {
            if (entry.kind === "prompt") return (
              <button key={entry.prompt.id} id={`${listId}-${i}`} type="button" role="option" tabIndex={-1}
                aria-selected={i === selected} data-saved-prompt={entry.prompt.id}
                onClick={() => activate(entry)} onMouseEnter={() => setSel(i)} className={`${ROW} ${rowTone(i === selected)} rounded-md`}>
                <UIIcon icon={Sparkles} size={16} aria-hidden className="shrink-0 text-[var(--v2-accent-text)]" />
                <span className="shrink-0 font-medium text-[var(--v2-text)]">{entry.prompt.name}</span>
                <span className="v2-mono shrink-0 rounded bg-[var(--v2-panel-2)] px-1.5 py-0.5 text-v2-small text-[var(--v2-text-2)]">Run in {activeProject}</span>
                <span className="min-w-0 flex-1 truncate text-v2-small text-[var(--v2-muted)]">{entry.prompt.text}</span>
                {i < 6 && <span data-jump-shortcut={i + 1} className="shrink-0"><Kbd>{formatShortcut(`Mod+${i + 1}`)}</Kbd></span>}
              </button>
            );
            const { row } = entry;
            const age = formatJumpAge(row.ts, clockNow);
            const dot = attentionDotStyle(row.attention);
            return (
              <button key={row.key} id={`${listId}-${i}`} type="button" role="option" tabIndex={-1}
                aria-selected={i === selected} data-jump-row={row.session} data-attention-rank={row.attention.rank}
                onClick={() => activate(entry)} onMouseEnter={() => setSel(i)} className={`${ROW} ${rowTone(i === selected)} rounded-md`}>
                <span role="img" aria-label={ATTENTION_LABEL[row.attention.rank]} title={ATTENTION_LABEL[row.attention.rank]}
                  data-attention-dot={row.attention.rank} className={`inline-block size-2 shrink-0 rounded-full ${dot.className}`} style={dot.style} />
                <span className="shrink-0 font-medium text-[var(--v2-text)]">{row.label}</span>
                {row.project && <span className="v2-mono shrink-0 rounded bg-[var(--v2-panel-2)] px-1.5 py-0.5 text-v2-small text-[var(--v2-text-2)]">{row.project}</span>}
                {row.machine && <span className="v2-mono shrink-0 text-v2-small text-[var(--v2-muted)]">{row.machine}</span>}
                <span className="min-w-0 flex-1 truncate text-v2-small text-[var(--v2-muted)]"
                  title={row.reason && row.detail ? `${row.reason} — ${row.detail}` : row.reason ?? row.doing}>
                  {row.reason && <span data-jump-reason className="text-[var(--v2-warn)]">{row.reason}</span>}
                  {row.cardNumber != null && row.cardTitle ? (
                    <span className={row.reason ? "ml-2" : undefined}>
                      <span className="v2-mono mr-1.5 text-[var(--v2-text-2)]">#{row.cardNumber}</span>
                      <span>{row.cardTitle}</span>
                    </span>
                  ) : row.reason ? null : row.doing}
                </span>
                {row.prNumbers.length > 0 && <span className="v2-mono shrink-0 rounded bg-[var(--v2-panel-2)] px-1.5 py-0.5 text-v2-micro text-[var(--v2-accent-text)]">PR #{row.prNumbers[0]}</span>}
                {age && <span data-jump-age className="v2-mono shrink-0 text-v2-small text-[var(--v2-faint)]">{age}</span>}
                {i < 6 && <span data-jump-shortcut={i + 1} className="shrink-0"><Kbd>{formatShortcut(`Mod+${i + 1}`)}</Kbd></span>}
              </button>
            );
          })
        )}
      </div>
    </Dialog>
  );
}
