import { LiveChatContext, LiveChatSign } from "../../../features/live/LiveChatSign";
import { registerLiveSender } from "../../../features/live/actions";
import { createPortal } from "react-dom";
import { useAgentSwitch } from "../../../features/chat/switch/useAgentSwitch";
import { useControlError } from "../../../features/chat/useControlError";
import { ReviewDraftContext, takeReviewDraft } from "./reviewDraft";
// Composer2 standing in for the classic composer inside the classic Chat, through Chat's own
// `deps.Composer` seam. It sends over the identical path: invoke("pane_send") with herdr's verdict (#13987).
// #14488: words and chips live in the classic composerDraft slots — one per project, debounced to
// composer_draft_set — so a draft survives a restart and never rides into another project.
import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ComponentProps } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { Composer } from "../../../features/chat/Composer";
import { modelLabel } from "../../../features/chat/modelLabel";
import { useSessionModels } from "../../../features/chat/useSessionModels";
import { brandOfModel, modelLabel as vendorModelLabel } from "../../ui/identity";
import { useBoundChat, sendEcho, canSendDraft, draftSlots, emptyDraft, flushSaves, isEmptyDraft, openDraft, scheduleSave, useSentDraft, watchSlot, type ComposerDraft } from "../../../features/chat/composerDraft";
import { useSavedPrompts } from "../../../features/chat/savedPrompts";
import { takeSavedPrompt, watchSavedPrompt } from "../../shell/savedPromptIntent";
import { prepareChatText, composerSlot, type PromptVerdict } from "../../../features/chat/streaming";
import { parseAutonomy } from "./useWorkspaceData";
import { savePermission } from "../../../features/settings/savePermission";
import { addChips } from "../../../features/chat/attachments";
import { useAttachments } from "../../ui/useAttachments";
import { Composer2, type Choice } from "../../ui/Composer2";
import { fullAutoMode, useAgentMode } from "./useAgentMode";
import { featureRange, useAgentCliCompatibility } from "../../shell/agentCli";

import { searchFiles } from "../../../features/code/fileApi";

type ClassicProps = ComponentProps<typeof Composer>;

// #13984 drill: the same options the classic composer offers, now listed with what each does.
const MODEL_CHOICES: readonly Choice[] = [
  { value: "default", label: "Default", description: "Claude Code's own default for this account" },
  { value: "opus", label: "Opus", description: "Complex work and everyday tasks" },
  { value: "fable", label: "Fable", description: "The toughest problems" },
  { value: "sonnet", label: "Sonnet", description: "Most efficient for simpler tasks" },
];
const EFFORT_CHOICES: readonly Choice[] = [
  { value: "low", label: "Low" }, { value: "medium", label: "Medium" }, { value: "high", label: "High" },
  { value: "xhigh", label: "Extra high" }, { value: "max", label: "Max" },
];
// The harness dial applies on the next launch; the baton dial controls automatic handoffs.
const PERMISSION_CHOICES: readonly Choice[] = [
  { value: "prompt", label: "Ask before acting", short: "Ask first", icon: "lock", description: "The agents ask before they run a command, edit a file or install anything. Takes effect when the session next starts." },
  { value: "bypass", label: "Act without asking", short: "Bypass", icon: "zap", tone: "warn", description: "The agents run commands, edit files and use the network on their own, as you. Takes effect when the session next starts." },
  { value: "auto", label: "Full auto", short: "Full auto", icon: "zap", tone: "warn", description: "Switch Claude to Auto now, bypass permissions on the next launch and hand off automatically." },
];
const PERMISSION_HEADING = "Project permissions";

/** A readable model name for whichever vendor is orchestrating (#14018); Claude keeps the classic label. */
export function shownModel(model: string | undefined): string {
  if (!model) return "model unknown";
  return brandOfModel(model) === "claude" ? modelLabel(model).full.replace(/ \(.*\)$/, "") : vendorModelLabel(model);
}

/** Model, effort and the launch pair are Claude Code's commands; another harness gets none until its own are verified (#14018). */
export function isClaudeHosted(model: string | undefined): boolean {
  return !model || brandOfModel(model) === "claude";
}

/** The picker value the running model corresponds to; "default" is never claimed, since the id cannot say. */
function modelChoiceOf(model: string): string | null {
  const m = model.toLowerCase();
  return MODEL_CHOICES.find(c => c.value !== "default" && m.includes(c.value))?.value ?? null;
}

function useHarness(project: string) {
  const [state, setState] = useState<{ project: string; permission: string; auto: boolean } | null>(null);
  const generation = useRef(0);
  const [error, setError] = useState<string | null>(null);
  const accept = (raw: string) => {
    const resolved = parseAutonomy(raw);
    if (resolved?.harness !== "prompt" && resolved?.harness !== "bypass") {
      throw new Error("Project permission setting was not returned");
    }
    setState({ project, permission: resolved.harness === "bypass" && resolved.baton === "auto" ? "auto" : resolved.harness, auto: resolved.harness === "bypass" && resolved.baton === "auto" });
  };
  useEffect(() => {
    let alive = true;
    const read = () => {
      const version = ++generation.current;
      invoke<string>("autonomy_get", { project }).then(raw => {
        if (alive && version === generation.current) { accept(raw); setError(null); }
      }).catch(e => {
        if (alive && version === generation.current) { setState(null); setError(String(e)); }
      });
    };
    setState(null);
    read();
    window.addEventListener("focus", read);
    window.addEventListener("project-permissions-changed", read);
    return () => {
      alive = false;
      generation.current++;
      window.removeEventListener("focus", read);
      window.removeEventListener("project-permissions-changed", read);
    };
  }, [project]);
  const set = (value: string) => {
    const version = ++generation.current;
    setError(null);
    savePermission(project, value === "auto" ? "bypass" : value, value === "auto" ? "auto" : "ask")
      .then(raw => { if (version === generation.current) accept(raw); })
      .catch(e => {
        if (version !== generation.current) return;
        setError(e instanceof Error ? e.message : String(e));
        // One of the two settings may have been saved: show what is true now.
        invoke<string>("autonomy_get", { project })
          .then(raw => { if (version === generation.current) accept(raw); }).catch(() => {});
      });
  };
  return { permission: state?.project === project ? state.permission : undefined, auto: state?.project === project && state.auto, set, error };
}

export function ComposerAdapter(p: ClassicProps) {
  const input = useBoundChat(p.project, p.target);
  const consumed = useRef<string | null>(null);
  const caret = useRef<Caret | null>(null);
  if (p.target?.startsWith("chat:") && !input) return null;
  // Remount the attachment hook too. A pending clipboard read belongs to the outgoing draft.
  const slot = input?.slot ?? p.project;
  return <SessionComposer key={slot} {...p} slot={slot} input={input} consumed={consumed} caret={caret} />;
}

type Caret = { project: string; start: number; end: number };

function SessionComposer(p: ClassicProps & {
  slot: string; input: ReturnType<typeof useBoundChat>; consumed: React.RefObject<string | null>; caret: React.RefObject<Caret | null>;
}) {
  const { slot, input, consumed, caret } = p;
  const [current, setCurrent] = useState<ComposerDraft>(() => draftSlots.get(slot) ?? emptyDraft(slot));
  const reviewDraft = useContext(ReviewDraftContext);
  const composerRoot = useRef<HTMLDivElement>(null);
  // A reconnect swaps the box for a new one. Without the caret the next paste goes nowhere (#18935).
  useLayoutEffect(() => {
    const box = composerRoot.current?.querySelector("textarea");
    const held = caret.current;
    caret.current = null;
    if (box && held?.project === p.project && document.activeElement === document.body && !box.closest("[hidden],[inert]")) {
      box.focus();
      box.setSelectionRange(held.start, held.end);
    }
    return () => {
      if (box && document.activeElement === box) caret.current = { project: p.project, start: box.selectionStart, end: box.selectionEnd };
    };
  }, []);  // eslint-disable-line react-hooks/exhaustive-deps
  const [focusReview, setFocusReview] = useState(false);
  useEffect(() => {
    if (!focusReview) return;
    const box = composerRoot.current?.querySelector("textarea");
    box?.focus();
    box?.setSelectionRange(reviewDraft?.text.length ?? 0, reviewDraft?.text.length ?? 0);
    setFocusReview(false);
  }, [focusReview, reviewDraft]);
  const value = current.text;
  const [note, setNote] = useControlError(p.target, p.working, p.assistantActivity ?? "");
  const sessionModels = useSessionModels(p.target, p.agent ?? "claude", p.working, p.assistantActivity ?? "");
  const [effort, setEffort] = useState<string | null>(null);
  const harness = useHarness(p.project);
  useEffect(() => {
    p.onLongRunChange(harness.auto);
  }, [harness.auto, p.onLongRunChange]);
  // #14030: the Mode menu consults the table — below the feature's verified range it shows its
  // honest unavailable row; above it the closed-loop read stays the guard.
  const mode = useAgentMode(p.target, p.working, featureRange(useAgentCliCompatibility(), "Mode menu"));
  useEffect(() => {
    let stopped = false;
    const off = listen<string>("session-controls-changed", event => {
      if (stopped || event.payload !== p.project) return;
      mode.read();
      window.dispatchEvent(new Event("project-permissions-changed"));
    });
    return () => { stopped = true; void off.then(unlisten => unlisten()); };
  }, [p.project, mode.read]);
  const liveAuto = mode.mode === "auto" || mode.mode === "bypassPermissions";
  const pickPermission = (value: string) => {
    if (value !== "auto" || !mode.supported) { harness.set(value); return; }
    void control(async () => {
      if (await mode.set(fullAutoMode(mode))) harness.set(value);
    });
  };
  const attachments = useAttachments();
  const savedPrompts = useSavedPrompts();
  const fileSearch = useCallback((query: string) => searchFiles(p.project, query), [p.project]);
  const ready = () => !!composerRoot.current && !composerRoot.current.closest("[hidden],[inert]") && (!input || input.active());
  const disabledReason = !p.live ? p.liveWhy : !p.target ? "There is no pane to send to" : null;
  // Chips are born in the attachments hook (drop, paste, pick); the draft mirrors them so the slot
  // and the disk copy carry the whole draft. The ref skips the mount pass: a slot-restored draft's
  // chips must not be wiped by the hook's initial empty row.
  const seenChips = useRef(attachments.chips);
  useEffect(() => {
    if (seenChips.current === attachments.chips) return;
    seenChips.current = attachments.chips;
    setCurrent(c => c.chips.length || attachments.chips.length ? { ...c, chips: attachments.chips } : c);
  }, [attachments.chips]);
  // Every edit lands in the project's slot and, debounced, on disk. An untouched empty draft is
  // not written: it would clobber the persisted one before the restore below has read it.
  useEffect(() => {
    if (isEmptyDraft(current) && !draftSlots.get(current.project)) return;
    draftSlots.put(current);
    scheduleSave(current);
  }, [current]);
  useEffect(() => () => flushSaves(), []);
  useSentDraft(current, p.sentMessages, (sent, left) => {
    // The chips may have made a new object of the same draft by now: compared by identity, a draft
    // read at start was never cleared, and each try asked for the next one without end (#18935).
    setCurrent(c => c.text === sent.text && c.at === sent.at ? left : c);
    if (left.chips.length !== sent.chips.length) attachments.restore(left.chips);
  });
  useEffect(() => {
    const draft = draftSlots.get(slot);
    if (draft) attachments.restore(draft.chips);
    // The saved draft may come late: it joins what was typed and attached meanwhile.
    const off = watchSlot(slot, joined => {
      setCurrent(joined);
      attachments.restore(addChips(joined.chips, seenChips.current));
    });
    void openDraft(slot);
    return off;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slot]);
  useEffect(() => {
    if (reviewDraft?.project !== p.project || (input && input.seat !== "orchestrator")) return;
    const text = takeReviewDraft(reviewDraft);
    if (text === null) return;
    setCurrent(c => ({ ...c, at: Date.now(), text: text + (c.text ? `\n${c.text}` : "") }));
    if (reviewDraft.chips?.length) attachments.restore([...attachments.chips, ...reviewDraft.chips]);
    setFocusReview(true);
  }, [reviewDraft, p.project, p.target, input]);
  const control = async <T,>(write: () => Promise<T>) => {
    if (!ready() || !p.target) return;
    await (input ? input.run(write) : write()).then(() => {
      setNote(null);
      sessionModels.clearError();
    }).catch(e => setNote(String(e)));
  };
  const line = (text: string) => invoke<PromptVerdict>("pane_send", { target: p.target, text })
    .then(d => d ?? { outcome: "stalled", error: "the desktop did not answer" },
      e => ({ outcome: "stalled", error: String(e) }));
  const switching = useAgentSwitch(p.project, p.agent,
    p.orchestrator !== false && (!input || input.seat === "orchestrator"), p.live && !!p.target && ready(), async text => {
      if (!p.target || disabledReason || !ready()) throw new Error("The new agent is not ready for messages");
      let accepted = false;
      await sendEcho(text, p.project, p.target, p.userTexts, async () => {
        const verdict = await line(text);
        accepted = verdict.outcome === "sent" || verdict.outcome === "delivered";
        return verdict;
      }, undefined, p.working);
      if (!accepted) throw new Error("The new agent did not accept the message");
      p.onSent();
    }, p.switchSuccessInTranscript);
  useEffect(() => {
    p.onSwitchState?.({ project: p.project, runs: switching.runs, switching: switching.switching });
  }, [p.project, p.onSwitchState, switching.runs, switching.switching]);
  const liveChat = useContext(LiveChatContext);
  const notifyLiveSent = (text: string) => {
    if (liveChat?.project === p.project && /^\s*looks\s+good\s*:/i.test(text)) {
      void liveChat.api.chatSent(p.project, text, crypto.randomUUID()).catch(() => {});
    }
  };
  const queueing = useRef(false);
  const send = (raw: string) => {
    // #14488: the draft goes only to the project it was written for, refused here the classic way.
    if (!canSendDraft(current, slot)) { setNote("This draft belongs to another project — not sent"); return; }
    // #13984 drill: chips serialize at send and clear with the words, the classic order (serializeForSend, then normalize).
    const text = prepareChatText(attachments.serialize(raw));
    if (!text || !ready()) return;
    if (switching.switching) {
      if (queueing.current) return;
      queueing.current = true;
      notifyLiveSent(text);
      const sentChips = new Set(attachments.chips.map(chip => chip.id));
      void switching.enqueue(text).then(() => {
        setCurrent(c => ({ ...c, text: c.text === raw ? "" : c.text, chips: c.chips.filter(chip => !sentChips.has(chip.id)) }));
        for (const id of sentChips) attachments.remove(id);
        setNote(null);
      }).catch(e => setNote(String(e))).finally(() => { queueing.current = false; });
      return;
    }
    if (!p.target || disabledReason) return;
    notifyLiveSent(text);
    void sendEcho(text, p.project, p.target, p.userTexts, () => line(text), undefined, p.working).then(() => { p.onSent(); mode.read(); });
    setCurrent(emptyDraft(slot));
    attachments.clear();
    setNote(null);
  };
  useEffect(() => {
    const run = () => {
      if (!p.target || disabledReason || !ready()) return;
      const prompt = takeSavedPrompt(p.project);
      if (prompt) send(prompt.text);
    };
    run();
    return watchSavedPrompt(run);
  });
  useEffect(() => {
    if (!p.suggestion) { consumed.current = null; return; }
    if (consumed.current === p.suggestion) return;
    consumed.current = p.suggestion;
    if ((!switching.switching && (!p.target || disabledReason)) || !ready()) return;
    const text = prepareChatText(p.suggestion);
    if (!text) return;
    notifyLiveSent(text);
    if (switching.switching) { void switching.enqueue(text).catch(e => setNote(String(e))); }
    else if (p.target) void sendEcho(text, p.project, p.target, p.userTexts, () => line(text), undefined, p.working).then(p.onSent);
    p.onSuggestionHandled?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.suggestion]);
  useEffect(() => {
    if (input?.seat !== "orchestrator") return;
    return registerLiveSender(p.project, async raw => {
      if (!p.target || disabledReason || !ready() || !input.active()) throw new Error("Open the project's chat to send this message.");
      const text = prepareChatText(raw);
      if (switching.switching) { await switching.enqueue(text); return; }
      let accepted = false;
      await sendEcho(text, p.project, p.target, p.userTexts, async () => {
        const result = await line(text);
        accepted = result.outcome === "sent" || result.outcome === "delivered";
        return result;
      }, undefined, p.working);
      p.onSent();
      if (!accepted) throw new Error("The message was not accepted. Check the chat to try again.");
    });
  });
  // The pills hide while there are words in the box: report the draft, as the classic composer does.
  useEffect(() => { p.onDraftChange?.(value); }, [value]);  // eslint-disable-line react-hooks/exhaustive-deps
  // #14487: interrupting is a KEY, not a message — the classic stop, over the same pane_keys
  // command. The slot rule stays the classic composerSlot, never forked: a running turn with an
  // empty box stops, while words or chips queue a message instead (Claude Code queues mid-turn).
  const stop = () => {
    if (!p.target) return;
    void control(() => invoke("pane_keys", { target: p.target, keys: "Escape" })
      .catch(e => { throw new Error(`Not interrupted: ${String(e)}`); }));
  };
  const stoppable = composerSlot(p.working, p.live, value, false, attachments.chips.length).kind === "stop" && !!p.target;
  const pickEffort = (v: string) => {
    if (!ready()) return;
    setEffort(v);
    void control(() => line(`/effort ${v}`));
    p.onDispatch("effort", v);
  };
  // The pick is per project and saved before the slash command, exactly as the classic composer does it.
  const modelChanging = useRef(false);
  const pickModel = (v: string) => {
    if (!ready() || modelChanging.current) return;
    if (!p.agent || p.agent === "claude" || p.agent === "codex") {
      modelChanging.current = true;
      void control(async () => { await sessionModels.set(v); p.onDispatch("model", v); })
        .finally(() => { modelChanging.current = false; });
      return;
    }
    void invoke("project_model_pick", { project: p.project, model: v })
      .catch(e => setNote(`Model not saved for this project: ${String(e)}`))
      .then(() => control(() => line(`/model ${v}`)));
    p.onDispatch("model", v);
  };
  const claude = p.agent ? p.agent === "claude" : isClaudeHosted(p.model);
  const frac = p.context.frac;
  const shown = note ?? sessionModels.error ?? mode.error ?? harness.error;
  const modeProps = mode.supported ? {
    mode: mode.mode, modeChoices: mode.choices, onModeChange: (value: string) => control(() => mode.set(value)),
    modeReading: mode.reading, modeHint: mode.unverifiedNote, onModeMenuOpen: mode.read,
  } : {};
  return (
    <div ref={composerRoot} className="v2-composer-gutter">
      {input?.seat === "orchestrator" && <LiveChatSign project={p.project} />}
      {p.switchHost ? createPortal(switching.panel, p.switchHost) : switching.panel}
      <div className="v2-composer-float flex flex-col gap-1.5">
        {shown && <div role="status" className="text-v2-body text-[var(--v2-warn)]">{shown}</div>}
        <Composer2 switchChoices={switching.choices} onAgentSwitch={switching.pick} switchBusy={switching.switching} fileSearch={fileSearch} onPickFile={attachments.addPath} busy={p.working} value={value} onChange={v => { setCurrent(c => ({ ...c, text: v, at: Date.now() })); if (note) setNote(null); mode.clearError(); }} onSend={send} {...modeProps}
          permissionHeading={PERMISSION_HEADING}
          label="Message the orchestrator" placeholder={switching.switching ? "Messages wait for the new agent" : "Message the orchestrator (⇧⏎ new line)"}
          agent="orchestrator" agentProvider={p.agent} model={{ id: p.model || "unknown", label: shownModel(p.model) }}
          modelChoices={claude ? MODEL_CHOICES : sessionModels.models} modelValue={claude ? modelChoiceOf(p.model || "") : p.model} onModelChange={pickModel}
          effort={claude ? effort : undefined} effortChoices={EFFORT_CHOICES} onEffortChange={pickEffort}
          permission={harness.auto && mode.supported && !liveAuto ? undefined : harness.permission}
          permissionChoices={PERMISSION_CHOICES} onPermissionChange={harness.permission ? pickPermission : undefined}
          contextPct={frac == null ? null : Math.round(frac * 100)} attachments={attachments} disabledReason={switching.switching ? null : disabledReason}
          savedPrompts={savedPrompts} onRunSavedPrompt={prompt => send(prompt.text)}
          onStop={stoppable && !switching.switching ? stop : undefined} />
      </div>
    </div>
  );
}
