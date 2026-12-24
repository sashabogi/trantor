// Live sessions share an input queue by pane and keep drafts and receipts by verified binding.
// Legacy composers still address their draft by project (#11665).
import { invoke, type InvokeArgs } from "@tauri-apps/api/core";
import { useEffect, useLayoutEffect, useSyncExternalStore, type RefObject } from "react";
import { receiptFor, type PromptVerdict } from "./streaming";
import { makeChip, type AttachmentChip } from "./attachments";
import { unsavedDraft } from "./unsavedDraft";

export type ChatBinding = {
  project: string; machine: string; seat: string; pane: string; sessionId: string; worktree: string;
  agent?: string;
  transcript?: string;
};

// Both faces resolve a local pane, but only Chat has a verified harness session.
// A remote subscription with the same pane name must never join that input queue.
function seatKey(project: string, seat: string, remote: string | null) {
  return JSON.stringify([project, seat, remote]);
}

type Face = { pane: string; drain?: () => void };
class SessionInput {
  retainers = 0;
  active: Face | null = null;
  chat: Face | null = null;
  terminal: Face | null = null;
  pending: Promise<void> | null = null;

  constructor(readonly key: string) {}

  select(face: Face | null) {
    if (face === this.active) return;
    this.active?.drain?.();
    this.active = face;
  }

  release() {
    if (!this.chat && !this.retainers && !this.pending && inputs.get(this.key) === this) inputs.delete(this.key);
  }

  // Invoke the first keystroke immediately. A rejected write releases the queue
  // exactly like a receipt, without running that operation a second time.
  enqueue<T>(write: () => Promise<T>): Promise<T> {
    const result = this.pending ? this.pending.then(write) : write();
    const finish = () => {
      if (this.pending === tail) { this.pending = null; this.release(); }
    };
    const tail = result.then(finish, finish);
    this.pending = tail;
    return result;
  }
}

const inputs = new Map<string, SessionInput>();
function inputFor(key: string) {
  let input = inputs.get(key);
  if (!input) { input = new SessionInput(key); inputs.set(key, input); }
  return input;
}

export function attachTerminalInput(project: string, seat: string, pane: string, remote: string | null,
  write: (data: string) => Promise<void>, drain: () => void) {
  const input = inputFor(seatKey(project, seat, remote));
  const face = { pane, drain };
  let detached = false;
  let lastWrite: Promise<void> | null = null;
  let releaseWrite: (() => void) | undefined;
  const current = () => input.terminal === face && (!input.chat || input.chat.pane === pane);
  const submit = (data: string) => {
    if (!current() || input.active !== face) return;
    const queued = input.enqueue(() => {
      if (detached) return Promise.resolve();
      // Only one write is in flight. Detach can retire its wait even if IPC loses the reply.
      return new Promise<void>(resolve => {
        releaseWrite = resolve;
        void write(data).then(resolve, resolve);
      });
    });
    lastWrite = queued;
    // A settled write needs no teardown delay. A newer queued paste still does.
    const settled = () => {
      if (lastWrite === queued) { lastWrite = null; releaseWrite = undefined; }
    };
    void queued.then(settled, settled);
  };
  input.retainers++;
  return {
    active: () => current() && input.active === face,
    focus: () => { if (current()) input.select(face); },
    enable(on: boolean) {
      if (on) {
        if (input.terminal && input.active === input.terminal) input.select(null);
        input.terminal = face;
        if (!input.active) input.select(face);
      } else if (input.terminal === face) {
        if (input.active === face) input.select(input.chat);
        input.terminal = null;
      }
    },
    write: submit,
    drop(data: string) {
      if (!current() || input.active !== face) return;
      drain();
      submit(data);
    },
    close(detach: () => void) {
      input.retainers--;
      if (input.active === face) input.select(input.chat);
      if (input.terminal === face) input.terminal = null;
      const finish = () => {
        if (detached) return;
        detached = true;
        releaseWrite?.();
        detach();
      };
      if (lastWrite) {
        const limit = setTimeout(finish, 5_000);
        const settled = () => { clearTimeout(limit); finish(); };
        void lastWrite.then(settled, settled);
      } else finish();
      input.release();
    },
  };
}

type ChatInput = {
  project: string;
  slot: string;
  seat: string;
  active(): boolean;
  focus(): void;
  run<T>(write: () => Promise<T>): Promise<T>;
};
const chats = new Map<string, ChatInput>();
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
function boundChat(project: string, target: string | null) {
  const chat = target ? chats.get(target) : undefined;
  return chat?.project === project ? chat : undefined;
}
export function useBoundChat(project: string, target: string | null) {
  return useSyncExternalStore(subscribe, () => boundChat(project, target));
}

export function useChatInput(binding: ChatBinding | null | undefined, target: string | null, root: RefObject<HTMLElement | null>) {
  useLayoutEffect(() => {
    if (!binding || !target) return;
    const { project, machine, seat, pane, sessionId, worktree } = binding;
    const input = inputFor(seatKey(project, seat, null));
    const face = { pane };
    const visible = () => !!root.current && !root.current.closest("[inert],[hidden]");
    const chat: ChatInput = {
      project, seat,
      slot: `session:${JSON.stringify([project, machine, seat, pane, sessionId, worktree])}`,
      active: () => input.active === face && input.chat === face && visible(),
      focus: () => { if (input.chat === face && visible()) input.select(face); },
      run(write) {
        if (!chat.active()) return Promise.reject(new Error("Chat is inactive. Nothing was sent."));
        return input.enqueue(() => {
          if (!chat.active()) return Promise.reject(new Error("Chat session changed. Nothing was sent."));
          return write();
        });
      },
    };
    if (seat === "orchestrator") adoptProjectDraft(project, chat.slot);
    if (visible()) input.select(face);
    input.chat = face;
    chats.set(target, chat);
    listeners.forEach(listener => listener());
    return () => {
      if (input.active === face) input.select(input.terminal);
      if (input.chat === face) input.chat = null;
      if (chats.get(target) === chat) chats.delete(target);
      input.release();
      listeners.forEach(listener => listener());
    };
  }, [binding, target, root]);
  return useBoundChat(binding?.project ?? "", target);
}

type InvokeFn = <T>(cmd: string, args?: InvokeArgs) => Promise<T>;

export type ComposerDraft = { project: string; text: string; chips: AttachmentChip[] };

export const emptyDraft = (project: string): ComposerDraft => ({ project, text: "", chips: [] });

export const isEmptyDraft = (d: ComposerDraft): boolean => !d.text && d.chips.length === 0;

/** A draft may only be sent to the project it was written in. The composer's `project` prop moves
 *  with the selection; the draft's own project does not, so a draft left behind by a switch that
 *  has not been swapped out yet can never reach the new project's agent. */
export const canSendDraft = (d: ComposerDraft, project: string): boolean => d.project === project;

// Chip ids are module-wide, not per composer instance: a remount (lens switch) must not restart
// the count and collide with the ids of chips restored from a slot.
let chipSeq = 0;
export const nextChipId = (): string => `chip-${chipSeq += 1}`;

// The in-memory slots survive project switches and lens switches (the composer unmounts and
// remounts); the disk copy below survives a restart. A slot exists once a draft was ever edited
// for the project, an emptied one included, so a cleared draft is not resurrected from disk.
const slots = new Map<string, ComposerDraft>();

// Claim an older project draft once. Subsequent watches and handoffs only see their own slots.
function adoptProjectDraft(project: string, slot: string) {
  const legacy = slots.get(project);
  if (!legacy || slots.has(slot) || isEmptyDraft(legacy)) return;
  const draft = { ...legacy, project: slot };
  slots.delete(project);
  slots.set(slot, draft);
  scheduleSave(emptyDraft(project));
  scheduleSave(draft);
}

export const draftSlots = {
  get: (project: string): ComposerDraft | undefined => slots.get(project),
  put: (draft: ComposerDraft): void => { slots.set(draft.project, draft); },
  /** Test seam: forget every slot, the way a fresh app launch starts. */
  reset: (): void => { publishEchoes([]); slots.clear(); pending.forEach(p => clearTimeout(p.timer)); pending.clear(); },
};

/** The persisted shape of a draft: the project is the row key, a chip is its path and size. */
type StoredDraft = { text: string; chips: { path: string; size: number | null }[] };

export function toStored(d: ComposerDraft): StoredDraft | null {
  if (isEmptyDraft(d)) return null;
  return { text: d.text, chips: d.chips.map(c => ({ path: c.path, size: c.size })) };
}

/** What a parsed config.json row can hold; fromStored narrows it field by field. */
export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
type JsonObject = { [key: string]: JsonValue };
const isJsonObject = (v: JsonValue | undefined): v is JsonObject => v instanceof Object && !Array.isArray(v);
const isJsonString = (v: JsonValue | undefined): v is string => String(v) === v;
const isJsonNumber = (v: JsonValue | undefined): v is number => Number.isFinite(v);

/** A stored row back into a draft for `project`, or null when it is not a draft we wrote. */
export function fromStored(project: string, raw: JsonValue): ComposerDraft | null {
  if (!isJsonObject(raw)) return null;
  const text = isJsonString(raw.text) ? raw.text : "";
  const chips: AttachmentChip[] = [];
  if (Array.isArray(raw.chips)) {
    for (const c of raw.chips) {
      if (!isJsonObject(c) || !isJsonString(c.path) || !c.path) continue;
      chips.push(makeChip(nextChipId(), c.path, isJsonNumber(c.size) ? c.size : null));
    }
  }
  const draft: ComposerDraft = { project, text, chips };
  return isEmptyDraft(draft) ? null : draft;
}

export const composerDraftApi = {
  get: async (project: string, invokeFn: InvokeFn = invoke): Promise<ComposerDraft | null> => {
    try {
      const stored = unsavedDraft.read(project) ?? await invokeFn<string>("composer_draft_get", { project });
      // SAFETY: JSON.parse yields a JsonValue by construction; fromStored checks every field it reads.
      return fromStored(project, JSON.parse(stored) as JsonValue);
    } catch { return null; }
  },
  set: async (draft: ComposerDraft, invokeFn: InvokeFn = invoke): Promise<void> => {
    try {
      const stored = JSON.stringify(toStored(draft));
      await invokeFn("composer_draft_set", { project: draft.project, draft: stored });
      unsavedDraft.saved(draft.project, stored);
    } catch { /* a refusing store keeps the draft in memory for this session only */ }
  },
};

// Writes are debounced per project: a keystroke must not cost a config.json rewrite. Leaving the
// composer (unmount) flushes what is pending so a quick quit does not lose the last words.
const SAVE_DELAY_MS = 400;
const pending = new Map<string, { draft: ComposerDraft; timer: ReturnType<typeof setTimeout> }>();

export function scheduleSave(draft: ComposerDraft, invokeFn: InvokeFn = invoke, delayMs = SAVE_DELAY_MS): void {
  unsavedDraft.keep(draft.project, JSON.stringify(toStored(draft)));
  const prior = pending.get(draft.project);
  if (prior) clearTimeout(prior.timer);
  const timer = setTimeout(() => {
    pending.delete(draft.project);
    void composerDraftApi.set(draft, invokeFn);
  }, delayMs);
  pending.set(draft.project, { draft, timer });
}

export function flushSaves(invokeFn: InvokeFn = invoke): void {
  for (const { draft, timer } of [...pending.values()]) {
    clearTimeout(timer);
    void composerDraftApi.set(draft, invokeFn);
  }
  pending.clear();
}

// Session-local sends outlive a composer unmount; only transcript arrival retires them.
type LocalEcho = { id: number; text: string; at: number; project: string; target: string;
  queued: boolean; outcome: "sending" | "delivered" | "sent" | "failed"; error?: string | null; before: string[]; ahead: number };
let echoSeq = 0;
let echoes: LocalEcho[] = [];
const echoListeners = new Set<() => void>();
const subscribeEchoes = (listener: () => void) => { echoListeners.add(listener); return () => { echoListeners.delete(listener); }; };
const echoSnapshot = () => echoes;
function publishEchoes(next: LocalEcho[]) {
  echoes = next;
  echoListeners.forEach(listener => listener());
}
export function clearQueuedEchoes(project: string, handle: string | null) {
  const target = boundChat(project, handle)?.slot ?? handle;
  if (!echoes.some(e => e.project === project && e.target === target && e.queued)) return;
  publishEchoes(echoes.map(e => e.project === project && e.target === target ? { ...e, queued: false } : e));
}
export function dismissEcho(id: number) { publishEchoes(echoes.filter(e => e.id !== id)); }

export function sendEcho(text: string, project: string, handle: string, before: string[],
  send: () => Promise<PromptVerdict>, retryId?: number, queued = false): Promise<void> {
  const chat = boundChat(project, handle);
  if (handle.startsWith("chat:") && !chat?.active()) return Promise.resolve();
  const target = chat?.slot ?? handle;
  if (retryId !== undefined && !echoes.some(e => e.id === retryId && e.target === target &&
    e.project === project && e.outcome === "failed")) return Promise.resolve();
  const ahead = echoes.filter(e => e.id !== retryId && e.project === project && e.target === target && e.text === text).length;
  const echo: LocalEcho = { queued, ahead, id: retryId ?? ++echoSeq, text, project, target, before: [...before], at: Date.now(), outcome: "sending" };
  publishEchoes(retryId === undefined ? [...echoes, echo] : echoes.map(e => e.id === retryId ? echo : e));
  return (chat ? chat.run(send) : send()).catch(error => ({ outcome: "failed", error: String(error) })).then(d => {
    publishEchoes(echoes.map(e => e.id !== echo.id ? e : { ...e,
      outcome: d?.outcome === "delivered" ? "delivered" : d?.outcome === "sent" ? "sent" : "failed",
      error: d?.error ?? (d ? d.outcome : "the desktop did not answer"),
    }));
  });
}

function arrived(echo: LocalEcho, texts: string[]) {
  // Ignore rows already present at submit, including a ring buffer's retained suffix.
  let overlap = Math.min(echo.before.length, texts.length);
  while (overlap > 0 && !echo.before.slice(-overlap).every((text, i) => text === texts[i])) overlap--;
  const remaining = texts.slice(overlap);
  const sent = echo.text.trim().replace(/^!/, "").trim();
  for (let occurrence = 0; occurrence <= echo.ahead; occurrence++) {
    if (receiptFor(echo, remaining, Date.now()) !== "delivered") return false;
    // Each occurrence acknowledges one send, even when the operator sends identical words twice.
    const whole = remaining.findIndex(t => t.includes(sent));
    if (whole >= 0) { remaining[whole] = remaining[whole].replace(sent, ""); continue; }
    for (const line of sent.split("\n").map(l => l.trim()).filter(Boolean)) {
      const at = remaining.findIndex(t => t.includes(line));
      if (at >= 0) remaining[at] = remaining[at].replace(line, "");
      else if (line.startsWith("/") || line.startsWith("~/")) {
        const image = remaining.findIndex(t => /\[Image #\d+\]/.test(t));
        if (image >= 0) remaining[image] = remaining[image].replace(/\[Image #\d+\]/, "");
      }
    }
  }
  return true;
}
export function useLocalEchoes(project: string, handle: string | null, texts: string[]) {
  const target = useBoundChat(project, handle)?.slot ?? handle;
  const snapshot = useSyncExternalStore(subscribeEchoes, echoSnapshot);
  const own = snapshot.filter(e => e.project === project && e.target === target);
  const received = own.filter(e => arrived(e, texts));
  useEffect(() => {
    if (received.length) publishEchoes(echoes.filter(e => !received.some(r => r.id === e.id)));
  }, [snapshot, project, target, texts]);
  // Filter in render so the real row and echo never coexist for a frame.
  return own.filter(e => !received.includes(e)).map(e => ({ ...e, target: handle ?? e.target }));
}
