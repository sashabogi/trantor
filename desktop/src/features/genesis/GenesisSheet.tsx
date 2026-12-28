import { useEffect, useReducer, useRef } from "react";
import { invoke, type InvokeArgs } from "@tauri-apps/api/core";
import { getCurrentWebview, type DragDropEvent } from "@tauri-apps/api/webview";
import { listen, type Event } from "@tauri-apps/api/event";
import { dropPointToCss } from "../../shared/dropPoint";
import { notifyOnce } from "../../shared/notify";
import { slugProjectName, PRD_REVIEW_KICKOFF } from "./genesis";
import { initialWizard, wizardReducer, canContinue, hasEntries, wakeMode, type Inspection, type Progress, type StartPath } from "./projectWizard";
import { QuestionStep } from "./QuestionStep";
import { FolderStep } from "./FolderStep";
import { MessageStep } from "./MessageStep";
import { ReadyStep } from "./ReadyStep";
import { CreatingStep } from "./CreatingStep";
import "./GenesisSheet.css";

export type GenesisSheetDeps = {
  invoke: <T>(cmd: string, args?: InvokeArgs) => Promise<T>;
  listenDrops: (handler: (event: Event<DragDropEvent>) => void) => Promise<() => void>;
  listenProgress?: (handler: (event: Progress) => void) => Promise<() => void>;
};
export const DEFAULT_GENESIS_DEPS: GenesisSheetDeps = {
  invoke: <T,>(cmd: string, args?: InvokeArgs) => invoke<T>(cmd, args),
  listenDrops: handler => getCurrentWebview().onDragDropEvent(handler),
  listenProgress: handler => listen<Progress>("genesis-progress", event => handler(event.payload)),
};
export function GenesisSheet({ devRoot, onClose, onMade, onCreated, deps = DEFAULT_GENESIS_DEPS }: {
  devRoot: string; onClose: () => void; onMade: (project: string) => void;
  onCreated: (project: string) => void; deps?: GenesisSheetDeps;
}) {
  const [s, dispatch] = useReducer(wizardReducer, devRoot, initialWizard);
  const current = useRef(s); current.current = s;
  const sheet = useRef<HTMLFormElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const active = useRef(true);
  const priorFocus = useRef(document.activeElement instanceof HTMLElement ? document.activeElement : null);
  const busy = useRef(false);
  const inspectionId = useRef(0);
  const closed = useRef(false);
  const close = () => { closed.current = true; onClose(); };
  const inspect = async (folder: string) => {
    if (!folder) return;
    const id = ++inspectionId.current;
    dispatch({ type: "inspecting", folder });
    try {
      const report = await deps.invoke<Inspection>("genesis_inspect", { folder });
      if (active.current && id === inspectionId.current) dispatch({ type: "inspected", requested: folder, report });
    } catch (e) {
      if (active.current && id === inspectionId.current && current.current.folder === folder) dispatch({ type: "error", message: (e instanceof Error ? e.message : String(e)) });
    }
  };
  const pickFolder = async () => {
    try {
      const folder = await deps.invoke<string | null>("genesis_choose_folder");
      if (!folder || !active.current) return;
      dispatch({ type: "folder", value: folder });
      if (current.current.path === "folder") void inspect(folder);
    } catch (e) { dispatch({ type: "error", message: (e instanceof Error ? e.message : String(e)) }); }
  };
  const choosePath = (path: StartPath) => { inspectionId.current++; dispatch({ type: "path", path }); };
  const pickFile = async () => {
    try {
      const path = await deps.invoke<string | null>("genesis_choose_file");
      if (path && active.current && !current.current.files.includes(path)) dispatch({ type: "file", path });
    } catch (e) { dispatch({ type: "error", message: (e instanceof Error ? e.message : String(e)) }); }
  };
  useEffect(() => { titleRef.current?.focus(); }, [s.step, s.phase]);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; priorFocus.current?.focus(); };
  }, []);
  useEffect(() => {
    if (s.step !== 2 || s.path !== "folder" || !s.folder || s.inspection) return;
    const timer = setTimeout(() => void inspect(s.folder), 350);
    return () => clearTimeout(timer);
  }, [s.step, s.path, s.folder]);
  useEffect(() => {
    let alive = true;
    const stops: (() => void)[] = [];
    const keep = (stop: () => void) => { if (alive) stops.push(stop); else stop(); };
    void deps.listenDrops(event => {
      const state = current.current;
      if (!alive || event.payload.type !== "drop" || state.phase !== "editing") return;
      const at = dropPointToCss(event.payload.position);
      const hit = document.elementFromPoint(at.x, at.y);
      if (!hit || !sheet.current?.contains(hit)) return;
      if (state.step === 1 && event.payload.paths[0]) {
        dispatch({ type: "path", path: "folder" });
        dispatch({ type: "folder", value: event.payload.paths[0] });
      } else if (state.step === 3) {
        for (const path of new Set(event.payload.paths)) if (!state.files.includes(path)) dispatch({ type: "file", path });
      }
    }).then(keep).catch(e => { if (alive) dispatch({ type: "error", message: (e instanceof Error ? e.message : String(e)) }); });
    if (deps.listenProgress) void deps.listenProgress(event => {
      if (alive && current.current.phase !== "editing") dispatch({ type: "progress", event });
    }).then(keep).catch(e => { if (alive) dispatch({ type: "error", message: (e instanceof Error ? e.message : String(e)) }); });
    return () => { alive = false; stops.forEach(stop => stop()); };
  }, [deps]);
  const create = async () => {
    if (busy.current) return;
    busy.current = true;
    const chosen = current.current;
    dispatch({ type: "start" });
    let project = chosen.project;
    try {
      if (!project) {
        let reviewBrief = chosen.review ? chosen.message : "";
        if (chosen.review) for (const path of chosen.files) {
          const text = await deps.invoke<string>("genesis_read_brief", { path });
          reviewBrief += `${reviewBrief ? "\n\n" : ""}${path}\n${text}`;
        }
        const raw = await deps.invoke<string>("project_new", { args: {
          name: slugProjectName(chosen.name), folder: chosen.folder, source: chosen.path === "clone" ? chosen.source.trim() : null,
          start: chosen.path, leaveOut: chosen.path === "folder" ? chosen.leaveOut : [], reviewBrief, permissions: chosen.permissions,
        } });
        // SAFETY: project_new returns the CLI's JSON result, with project/name and dir.
        const made = JSON.parse(raw) as { project?: string; name: string; dir: string };
        project = made.project ?? made.name;
        dispatch({ type: "made", project });
        onMade(project);
      }
      await deps.invoke<string>("project_wake", { project, kickoff: chosen.review ? PRD_REVIEW_KICKOFF : chosen.message, files: chosen.files, mode: wakeMode(chosen) });
      if (!closed.current && active.current) onCreated(project);
    } catch (e) {
      dispatch({ type: "failed", message: (e instanceof Error ? e.message : String(e)) });
      if (closed.current || !active.current) void notifyOnce({ title: project ? "The agent did not start" : "The project did not start", body: (e instanceof Error ? e.message : String(e)) });
    } finally { busy.current = false; }
  };
  const editing = s.phase === "editing";
  const title = !editing ? s.phase === "failed" ? s.project ? `${s.project} is made, but its agent did not start` : `${s.name} did not finish starting` : `Starting ${s.name}`
    : s.step === 1 ? "Start a project" : s.step === 2 ? s.path === "folder" ? "Your folder" : s.path === "clone" ? "Your Git address" : "Your new project" : s.step === 3 ? "First message" : "Ready to start";
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!editing || !canContinue(s)) return;
    if (s.step === 4) void create(); else dispatch({ type: "next" });
  };
  return <div className="genesis-backdrop" onMouseDown={e => { if (e.target === e.currentTarget && editing && !hasEntries(s)) close(); }}>
    <form ref={sheet} className="genesis-window" role="dialog" aria-modal="true" aria-labelledby="genesis-title" data-modal-sheet-open="true" onSubmit={submit}
      onKeyDown={e => {
        if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); }
        if (e.key !== "Tab") return;
        const items = [...(sheet.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), textarea:not(:disabled)') ?? [])];
        const first = items[0], last = items[items.length - 1];
        if (e.shiftKey && (document.activeElement === first || document.activeElement === titleRef.current)) { e.preventDefault(); last?.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first?.focus(); }
      }}>
      <div className="hd"><div className="sp1"><h2 id="genesis-title" tabIndex={-1} ref={titleRef}>{title}</h2>
        {editing && s.step === 1 && <p>What do you have?</p>}{editing && s.step === 3 && <p>The agent gets this word for word when it starts.</p>}
        {!editing && s.phase !== "failed" && <p>You can close this window. It goes on by itself.</p>}</div>{editing && <span className="step">Step {s.step} of 4</span>}</div>
      <div className="bd">
        {editing && s.step === 1 && <QuestionStep choose={choosePath} />}
        {editing && s.step === 2 && <FolderStep state={s} dispatch={dispatch} choose={() => void pickFolder()} inspect={() => { if (s.path === "folder" && !s.inspection) void inspect(s.folder); }} open={onCreated} />}
        {editing && s.step === 3 && <MessageStep state={s} dispatch={dispatch} choose={() => void pickFile()} />}
        {editing && s.step === 4 && <ReadyStep state={s} dispatch={dispatch} />}
        {!editing && <CreatingStep state={s} />}
        {editing && s.error && <p className="err" role="alert">{s.error}</p>}
      </div>
      <div className="ft">{((editing && s.step > 1) || (s.phase === "failed" && !s.project)) && <button type="button" className="b qt" onClick={() => dispatch({ type: "back" })}>Back</button>}<span className="sp1" />
        {s.phase === "failed" && s.project ? <button type="button" className="b" onClick={() => onCreated(s.project!)}>Open {s.project}</button> : <button type="button" className="b" onClick={close}>{editing ? "Cancel" : "Close"}</button>}
        {editing && s.step > 1 && <button className="b pri" type="submit" disabled={!canContinue(s)}>{s.step === 4 ? `Start ${slugProjectName(s.name)}` : "Continue"}</button>}
        {s.phase === "failed" && <button type="button" className="b pri" onClick={() => void create()}>Try again</button>}
      </div>
    </form></div>;
}
