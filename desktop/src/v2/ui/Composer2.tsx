import { pinLegend } from "./screenshotPinsModel";
import { ScreenshotPins } from "./ScreenshotPins";
import { useChatContextEnabled } from "./chatContextSettings";
import type { AttachmentChip } from "../../features/chat/attachments";
import { BrandMark } from "../../features/fleet/BrandMark";
import { Icon as UIIcon } from "./Icon";
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { ArrowUp, Paperclip, Sparkles, Square } from "lucide-react";
import type { SavedPrompt } from "../../features/chat/savedPrompts";
import { Avatar } from "./Avatar";
import { IconButton } from "./IconButton";
import { useMotionFrame } from "./motionTicker";
import { Ring } from "./Ring";
import "./composerFocus.css";
import { brandOfModel, seatLabel } from "./identity";
import { AttachmentRow } from "./AttachmentRow";
import type { AttachmentsApi } from "./useAttachments";
import { ChipMenu, ChoiceIcon, ChoiceRow, LevelPills, MenuHeading, MenuPanel, type Choice } from "./ComposerMenu";
import { Menu, MenuItem } from "./Menu";

export type { Choice } from "./ComposerMenu";

export type Composer2Props = {
  switchChoices?: readonly (Choice & { disabledReason?: string })[];
  onAgentSwitch?: (agent: string) => void;
  switchBusy?: boolean;
  fileSearch?: (query: string) => Promise<string[]>;
  onPickFile?: (path: string) => void;
  busy?: boolean;
  value: string;
  onChange: (value: string) => void;
  /** Called with the trimmed text on Enter or the send button; the parent clears `value`. */
  onSend: (text: string) => void;
  /** Accessible name of the text box, e.g. "Message codex-8". */
  label: string;
  placeholder?: string;
  /** Who answers: a seat or session name ("orchestrator", "codex-8"). */
  agent: string;
  agentProvider?: string;
  sendHint?: string;
  /** Model id ("claude-opus-5-5") and the name shown ("Opus 5.5"). */
  model: { id: string; label: string };
  /** The models this agent can switch to; omit and the model is a plain label. */
  modelChoices?: readonly Choice[];
  /** The choice the current model corresponds to, when known. */
  modelValue?: string | null;
  onModelChange?: (value: string) => void;
  /** Omit where the agent has no effort control; null = it has one but the level is not known. */
  effort?: string | null;
  effortChoices?: readonly Choice[];
  onEffortChange?: (value: string) => void;
  /** #14022: the hosted agent's live mode as read back; null = it has modes but the read failed. Omit with no modes. */
  mode?: string | null;
  /** Data-driven per harness: what this session's mode cycle offers. */
  modeChoices?: readonly Choice[];
  /** Settles when the switch has been read back or refused; the parent reports a refusal. */
  onModeChange?: (value: string) => Promise<void>;
  modeReading?: boolean;
  /** Why the mode could not be read (#15039): the chip's tooltip, never a banner above the composer. */
  modeHint?: string | null;
  onModeMenuOpen?: () => void;
  /** Omit where there is no permission level to show. */
  permission?: string;
  permissionChoices?: readonly Choice[];
  onPermissionChange?: (value: string) => void;
  /** The permission section's heading, when the default "Permission level for X" would mislead (#14022). */
  permissionHeading?: string;
  /** Opens the settings page behind the permission menu's last row. */
  onPermissionSettings?: () => void;
  /** Context window used, 0 to 100; null hides the ring (not reported yet). */
  contextPct: number | null;
  onAttach?: () => void;
  savedPrompts?: readonly SavedPrompt[];
  onRunSavedPrompt?: (prompt: SavedPrompt) => void;
  /** #14487: interrupt the running turn — while set, the one action button is Stop and Esc in the
   *  box does the same. The parent decides when a turn is stoppable; omit when it never is. */
  onStop?: () => void;
  /** Chips, drop, paste and picker (#13984 drill); omit and the paperclip stays as `onAttach` says. */
  attachments?: AttachmentsApi;
  /** Disables sending and says why. */
  disabledReason?: string | null;
};

function EffortBars({ lit, total }: { lit: number; total: number }) {
  return (
    <span aria-hidden className="inline-flex items-end gap-[1.5px]">
      {Array.from({ length: total }, (_, i) => (
        <span key={i} data-lit={i < lit || undefined} className="w-[2px] rounded-sm"
          style={{ height: 4 + i * 2, background: i < lit ? "var(--v2-accent)" : "var(--v2-track)" }} />
      ))}
    </span>
  );
}

/** The live mode rows: one switch at a time, the row in flight spins and further clicks are ignored (#14022). */
function ModeRows({ p, close, busy, setBusy }: {
  p: Composer2Props; close: () => void; busy: string | null; setBusy: (v: string | null) => void;
}) {
  const pick = (value: string) => {
    if (busy) return;
    if (value === p.mode) { close(); return; }
    setBusy(value);
    const done = () => { setBusy(null); close(); };
    p.onModeChange?.(value).then(done, done);
  };
  return (<>
    <MenuHeading>Mode{p.mode == null ? p.modeReading ? " · reading…" : " · not read yet" : ""}</MenuHeading>
    {p.modeChoices?.map(c => (
      <ChoiceRow key={c.value} choice={c} current={c.value === p.mode} busy={busy === c.value}
        leading={<ChoiceIcon choice={c} size={14} />} onPick={() => pick(c.value)} />
    ))}
  </>);
}

/** Who answers, its live mode, and what it may do without asking; the menu lists both with what they mean. */
function AgentChip(p: Composer2Props & { compact: boolean }) {
  const who = seatLabel(p.agent);
  // Held here, not in the menu, so closing and reopening mid-switch cannot start a second one.
  const [busy, setBusy] = useState<string | null>(null);
  const current = p.permissionChoices?.find(c => c.value === p.permission);
  const canPick = (!!current || p.mode !== undefined) && !!p.permissionChoices?.length && !!p.onPermissionChange;
  const hasMode = p.mode !== undefined && !!p.modeChoices?.length && !!p.onModeChange;
  const modeNow = p.modeChoices?.find(c => c.value === p.mode);
  const modeName = modeNow ? modeNow.short ?? modeNow.label : p.modeReading ? "Reading mode…" : "Mode unknown";
  const parts = [who, hasMode ? `mode: ${modeName}` : null, current ? `permission: ${current.label}` : null].filter(Boolean);
  const label = parts.length > 1 ? parts.join(", ") : `Answers: ${who}`;
  return (
    <ChipMenu group="agent" label={label} title={parts.length > 1 ? `${parts.join(" · ")}. Click to change.${hasMode && !modeNow && p.modeHint ? ` ${p.modeHint}` : ""}` : `Answers: ${who}`}
      menuLabel={hasMode ? "Mode and permission" : "Permission level"} className="py-0 pr-[6px] pl-[3px]" onOpen={p.onModeMenuOpen}
      chip={<>
        <Avatar name={p.agent} llm={p.agentProvider ?? brandOfModel(p.model.id)} size={20} />
        {p.compact && modeNow && <ChoiceIcon choice={modeNow} />}
        {!p.compact && hasMode && <span className={`ml-[5px] whitespace-nowrap ${modeNow ? "text-[var(--v2-text)]" : "text-[var(--v2-muted)]"}`}>{modeName}</span>}
        {current && !hasMode && <>
          <span aria-hidden className="px-[3px] text-[var(--v2-muted)]">·</span>
          <span className={`inline-flex items-center ${current.tone === "warn" ? "text-[var(--v2-warn)]" : "text-[var(--v2-text-2)]"}`}><ChoiceIcon choice={current} />{!p.compact && current.short && <span className="ml-1 whitespace-nowrap">{current.short}</span>}</span>
        </>}
      </>}>
      {canPick || hasMode ? close => (<>
        {hasMode && <ModeRows p={p} close={close} busy={busy} setBusy={setBusy} />}
        {canPick && <PermissionRows p={p} who={who} close={close} />}
      </>) : undefined}
    </ChipMenu>
  );
}

function PermissionRows({ p, who, close }: { p: Composer2Props; who: string; close: () => void }) {
  return (<>
    <MenuHeading>{p.permissionHeading ?? `Permission level for ${who}`}</MenuHeading>
    {p.permissionChoices?.map(c => (
      <ChoiceRow key={c.value} choice={c} current={c.value === p.permission} leading={<ChoiceIcon choice={c} size={14} />}
        onPick={() => { close(); if (c.value !== p.permission) p.onPermissionChange?.(c.value); }} />
    ))}
    {p.onPermissionSettings && (
      <button type="button" role="menuitem" onClick={() => { close(); p.onPermissionSettings?.(); }}
        className="v2-hover mt-1 block w-full rounded-lg border-0 border-t border-[var(--v2-edge)] bg-transparent px-2 py-1.5 text-left">
        <span className="block text-v2-base text-[var(--v2-text-2)]">Permission settings…</span>
        <span className="block text-v2-body text-[var(--v2-muted)]">Settings › Autonomy: the level new work starts at, and your rules</span>
      </button>
    )}
  </>);
}

/** The model and how hard it thinks; the menu lists the models and the effort levels by name. */
function ModelChip(p: Composer2Props & { compact: boolean }) {
  const efforts = p.effortChoices ?? [];
  const hasEffort = p.effort !== undefined && efforts.length > 0;
  const at = efforts.findIndex(c => c.value === p.effort);
  const effortName = at >= 0 ? efforts[at].label : "Effort";
  const canModel = !!p.modelChoices?.length && !!p.onModelChange;
  const canEffort = hasEffort && !!p.onEffortChange;
  const canSwitch = !!p.switchChoices?.length && !!p.onAgentSwitch;
  const label = hasEffort ? `Model: ${p.model.label}, effort: ${at >= 0 ? effortName : "not set"}` : `Model: ${p.model.label}`;
  return (
    <ChipMenu group="model" label={label} title={`Model: ${p.model.id}${hasEffort ? ` · effort ${at >= 0 ? effortName : "not set"}` : ""}${canModel || canEffort ? ". Click to change." : ""}`}
      menuLabel="Model and effort" className="shrink py-0 pr-[7px] pl-[8px]"
      chip={<>
        <BrandMark icon={p.agentProvider ?? brandOfModel(p.model.id)} size={14} />
        {!p.compact && <span className="ml-[5px] truncate text-[var(--v2-text)]">{p.model.label}</span>}
        {hasEffort && <>
          <span aria-hidden className="px-[5px] text-[var(--v2-muted)]">·</span>
          <EffortBars lit={at + 1} total={efforts.length} />
          {!p.compact && <span className={`ml-[5px] flex-none whitespace-nowrap ${at >= 0 ? "text-[var(--v2-text-2)]" : "text-[var(--v2-muted)]"}`}>{effortName}</span>}
        </>}
      </>}>
      {canModel || canEffort || canSwitch ? close => (<>
        {canModel && <>
          <MenuHeading>{(p.agentProvider ?? brandOfModel(p.model.id)) === "claude" ? "Model for this project" : "Model for this session"}</MenuHeading>
          {p.modelChoices?.map(c => (
            <ChoiceRow key={c.value} choice={c} current={c.value === p.modelValue}
              leading={<BrandMark icon={brandOfModel(c.value)} size={14} />}
              onPick={() => { close(); p.onModelChange?.(c.value); }} />
          ))}
        </>}
        {canSwitch && <>
          <MenuHeading>Switch orchestrator to</MenuHeading>
          {p.switchChoices?.map(choice => <MenuItem key={choice.value} label={`Switch to ${choice.label}`} icon={<BrandMark icon={choice.value} size={14} />} disabledReason={p.switchBusy ? "already switching" : choice.disabledReason}
            onSelect={() => { close(); p.onAgentSwitch?.(choice.value); }}>
            <span className="block font-medium">{choice.label}</span>
            <span className="block text-v2-body text-[var(--v2-muted)]">{choice.description}</span>
          </MenuItem>)}

        </>}
        {canEffort && <>
          <MenuHeading>Effort{at < 0 ? " · not set from here yet" : ""}</MenuHeading>
          <LevelPills label="Effort" choices={efforts} value={p.effort ?? null} onPick={v => p.onEffortChange?.(v)} />
        </>}
      </>) : undefined}
    </ChipMenu>
  );
}

// #14254: the box starts at two lines and grows with the text up to this height, then scrolls.
const MAX_BOX_PX = 240;

/** The busy line under the composer's top edge, posed by the shared ticker (#14997). */
function BusySweep() {
  const frame = useMotionFrame<HTMLSpanElement>();
  return <span className="v2-composer-sweep" aria-hidden="true"><span ref={frame} className="v2-sweep" /></span>;
}

function SavedPromptMenu({ prompts, onRun }: { prompts: readonly SavedPrompt[]; onRun: (prompt: SavedPrompt) => void }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLSpanElement>(null);
  return (
    <span ref={trigger} className="inline-flex shrink-0">
      <IconButton label="Run a saved prompt" title="Run a saved prompt" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(value => !value)}>
        <UIIcon icon={Sparkles} size={14} aria-hidden />
      </IconButton>
      <Menu open={open} onClose={() => setOpen(false)} label="Saved prompts" anchorRef={trigger} placement="top" align="right">
        <MenuHeading>Saved prompts</MenuHeading>
        {prompts.map(prompt => (
          <MenuItem key={prompt.id} label={`Run ${prompt.name}`} onSelect={() => onRun(prompt)}>
            <span className="block font-medium">{prompt.name}</span>
            <span className="block truncate text-v2-body text-[var(--v2-muted)]">{prompt.text}</span>
          </MenuItem>
        ))}
      </Menu>
    </span>
  );
}

export function Composer2(p: Composer2Props) {
  const id = useId();
  const footer = useRef<HTMLDivElement>(null);
  const [compact, setCompact] = useState(false);
  useLayoutEffect(() => {
    const row = footer.current;
    if (!row) return;
    // Leave room for both labelled menus, the context ring and all three actions.
    const measure = () => {
      const width = row.clientWidth;
      if (width > 0) setCompact(width < 520);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(row);
    return () => observer.disconnect();
  }, []);
  const box = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    el.style.height = "auto";
    // A zero reading means no layout (tests, a hidden pane): the two rows stand.
    if (el.scrollHeight > 0) el.style.height = `${Math.min(el.scrollHeight, MAX_BOX_PX)}px`;
  }, [p.value]);
  const [cursor, setCursor] = useState(p.value.length);
  const [dismissed, setDismissed] = useState(false);
  const [files, setFiles] = useState<string[]>([]);
  const [pick, setPick] = useState(0);
  const [fileError, setFileError] = useState<string | null>(null);
  const prefix = p.value.slice(0, cursor);
  const match = /(?:^|\s)@([^\s]*)$/.exec(prefix);
  const query = match && !dismissed ? match[1] : null;
  useEffect(() => {
    setFiles([]);
    setFileError(null);
    if (query === null || !p.fileSearch || !p.onPickFile) return;
    let alive = true;
    p.fileSearch(query).then(paths => {
      if (alive) { setFiles(paths); setPick(0); }
    }, () => { if (alive) setFileError("Could not search project files."); });
    return () => { alive = false; };
  }, [query, p.fileSearch, !!p.onPickFile]);
  const acceptFile = (path: string) => {
    const at = prefix.lastIndexOf("@");
    p.onChange(p.value.slice(0, at) + p.value.slice(cursor));
    p.onPickFile?.(path);
    setDismissed(true);
    setFiles([]);
    box.current?.focus();
  };
  const text = p.value.trim();
  const pinsEnabled = useChatContextEnabled("pins");
  const [annotating, setAnnotating] = useState<AttachmentChip | null>(null);
  const blocked = !!p.disabledReason || !!annotating;
  const att = p.attachments;
  const picker = useRef<HTMLInputElement>(null);
  const hasChips = !!att?.chips.length;
  // One Enter (or a click racing it) sends once: the guard holds until the parent clears or changes the text.
  const sent = useRef<string | null>(null);
  useEffect(() => { if (sent.current !== null && sent.current !== p.value) sent.current = null; }, [p.value]);
  const send = () => {
    if ((!text && !hasChips) || blocked || sent.current === p.value) return;
    sent.current = p.value;
    p.onSend(text);
  };
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (query !== null && p.fileSearch) {
      if (e.key === "Escape") { e.preventDefault(); setDismissed(true); setFiles([]); return; }
      if (files.length) {
        if (e.key === "ArrowDown") { e.preventDefault(); setPick(n => (n + 1) % files.length); return; }
        if (e.key === "ArrowUp") { e.preventDefault(); setPick(n => (n - 1 + files.length) % files.length); return; }
        if ((e.key === "Enter" || e.key === "Tab") && !e.shiftKey) { e.preventDefault(); acceptFile(files[pick]); return; }
      }
    }
    // #14487: Esc stops the running turn the way the button does. The parent sets onStop only
    // while a turn runs with nothing to queue, so the key and the button are always ONE action.
    if (e.key === "Escape" && p.onStop) { e.preventDefault(); p.onStop(); return; }
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(); }
  };
  return (
    <div ref={att?.rootRef} data-v2-composer data-drop-active={att?.dropActive || undefined}
      onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) { setDismissed(true); setFiles([]); } }}
      className={`v2-composer relative isolate flex min-w-0 flex-col gap-1.5 rounded-xl px-2.5 pt-2.5 pb-2 ${att?.dropActive ? "ring-2 ring-[var(--v2-accent-solid)]" : ""}`}>
      {p.busy && <BusySweep />}
      {files.length > 0 && <MenuPanel label="Project files">
        {files.map((path, i) => <ChoiceRow key={path} choice={{ value: path, label: path }} current={pick === i}
          onPick={() => acceptFile(path)} />)}
      </MenuPanel>}
      {fileError && <div role="status" className="text-v2-small text-[var(--v2-warn)]">{fileError}</div>}
      <label htmlFor={id} className="sr-only">{p.label}</label>
      <textarea id={id} ref={box} rows={2} value={p.value} placeholder={p.placeholder}
        onChange={e => { setCursor(e.target.selectionStart); setDismissed(false); p.onChange(e.target.value); }}
        onSelect={e => setCursor(e.currentTarget.selectionStart)}
        onKeyDown={onKey} onPaste={att?.onPaste}
        className="v2-composer-field resize-none overflow-y-auto border-0 bg-transparent p-[2px] text-v2-base text-[var(--v2-text)] placeholder:text-[var(--v2-muted)]" />
      {att && annotating && <ScreenshotPins key={annotating.id} chip={annotating} onClose={() => setAnnotating(null)} onApply={(path, legend, annotation) => {
        if (!att.chips.some(chip => chip.id === annotating.id)) return;
        att.replaceImage?.(annotating.id, path, annotation);
        const before = annotating.annotation;
        const oldLegend = before ? pinLegend(before.name, before.pins) : null;
        p.onChange(oldLegend && p.value.includes(oldLegend) ? p.value.replace(oldLegend, () => legend) : p.value ? `${p.value}\n\n${legend}` : legend);
      }} />}
      {att && <AttachmentRow chips={att.chips} onRemove={att.remove} onAnnotate={pinsEnabled && att.replaceImage ? setAnnotating : undefined} />}
      {att?.error && <div role="status" className="text-v2-small text-[var(--v2-warn)]">{att.error}</div>}
      <div ref={footer} className="relative flex min-w-0 flex-nowrap items-center gap-1.5">
        <ModelChip {...p} compact={compact} />
        <AgentChip {...p} compact={compact} />
        <span className="min-w-0 flex-1" />
        {p.contextPct != null && <Ring pct={p.contextPct} />}
        {att && <input ref={picker} type="file" accept="image/*" multiple hidden aria-label="Choose images to attach"
          onChange={e => { att.pick(Array.from(e.target.files ?? [])); e.target.value = ""; }} />}
        {p.savedPrompts?.length && p.onRunSavedPrompt ? <SavedPromptMenu prompts={p.savedPrompts} onRun={p.onRunSavedPrompt} /> : null}
        {(att || p.onAttach) && <IconButton label="Attach a file or image"
          title={att ? "Attach images (drop or paste any file or image onto the box)" : "Attach"}
          round onClick={att ? () => picker.current?.click() : p.onAttach}><UIIcon icon={Paperclip} size={14} aria-hidden /></IconButton>}
        {/* #14487: one action slot, two states — the classic composer's #5556 pattern. While the
            parent says a turn is running (onStop set) the slot stops it in warn amber; Esc and the
            click ride the same handler, and the button never sits beside a Send. */}
        {!p.onStop && p.sendHint && <span title={p.sendHint} className="truncate text-v2-small text-[var(--v2-muted)]">{p.sendHint}</span>}
        {p.onStop ? (
          <button type="button" aria-label="Stop" title="Interrupt this turn (Esc)" onClick={p.onStop}
            className="v2-control inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-[var(--v2-control-edge)] bg-[var(--v2-panel-2)] text-[var(--v2-text-2)]">
            <UIIcon icon={Square} size={16} aria-hidden />
          </button>
        ) : (
          <button type="button" aria-label="Send" title={p.disabledReason || (text || hasChips ? "Send (Enter)" : "Type a message to send")}
            disabled={(!text && !hasChips) || blocked} onClick={send}
            data-variant="primary"
            className="v2-control inline-flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-full border border-[var(--v2-accent-text)] bg-[var(--v2-accent-solid)] text-[var(--v2-on-accent)] hover:bg-[var(--v2-accent-solid-hover)] active:bg-[var(--v2-accent-solid-pressed)]">
            <UIIcon icon={ArrowUp} size={14}  aria-hidden />
          </button>
        )}
      </div>
    </div>
  );
}
