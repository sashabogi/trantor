import { invoke } from "@tauri-apps/api/core";
// The Browser tab: the project's shared page host — address bar, the line that says who is driving,
// and the placeholder the native webview covers (#14489 contract, #14505). Wave 2 (#14516) adds the
// page strip (D), the Inspector and Devices buttons, the More menu, the find bar, the device bar and
// the history/favorites/permissions panel (F); every action is one Tauri command.
import { useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { addressToUrl, drivingLine, rectOf, type BrowserPreview } from "./browserModel";
import { BrowserToolbar } from "./BrowserToolbar";
import { useBrowser } from "./useBrowser";

/** #14549: what the tab asked the native page to do, in the app log (one line per change). */
const traceBrowser = (line: string): void => { void invoke("app_log", { line: `browser tab ${line}` }).catch(() => {}); };

const LINE_BUTTON = "v2-hover inline-flex h-[22px] shrink-0 items-center rounded-md border border-[var(--v2-edge-2)] bg-transparent px-2 text-v2-small font-medium text-[var(--v2-text)]";
const LINE_BUTTON_QUIET = "v2-hover inline-flex h-[22px] shrink-0 items-center rounded-md border-0 bg-transparent px-2 text-v2-small text-[var(--v2-muted)]";

export function BrowserTab({ project, maximized = false, onMaximize, previews = [], onScreenshot, onPickElement, onLoadingChange }: {
  project: string;
  onLoadingChange?: (loading: boolean) => void;
  /** Esc restores a maximized browser from anywhere in the tab. */
  maximized?: boolean;
  onMaximize: (maximized: boolean) => void;
  /** Dev servers detected in this project’s seat terminals. */
  previews?: BrowserPreview[];
  // #14505: the chat actions land with B3; until then the buttons are inert on purpose.
  onScreenshot?: () => void;
  onPickElement?: () => void;
}) {
  const browser = useBrowser(project);
  const { state, ask, read, steps, commands } = browser;
  const loading = state.pages.find(page => page.id === state.active_page)?.loading ?? state.loading;
  useEffect(() => { onLoadingChange?.(loading); }, [onLoadingChange, loading]);
  const [stepsOpen, setStepsOpen] = useState(false);
  const regionRef = useRef<HTMLDivElement | null>(null);
  const openedRef = useRef(false);
  const line = drivingLine(state);

  // The region is where the native page sits: once the state is known, open the browser into it
  // once, then follow every resize (a column drag, a maximize) with the fresh rect. Moves that
  // resize nothing re-run this when the pop-out returns the page or the column maximizes.
  useEffect(() => {
    const el = regionRef.current;
    if (!read || !el || state.popped_out) return;
    if (!openedRef.current) {
      openedRef.current = true;
      const r = rectOf(el);
      traceBrowser(`open rect=${Math.round(r.x)},${Math.round(r.y)},${Math.round(r.w)}x${Math.round(r.h)} url=${state.url ?? "none"}`);
      commands.open(r);
    }
    // The native page does not move with the DOM: a banner or the seat strip shifting the region
    // without resizing it left the page covering the address bar. Check every frame, send on change.
    let last = "";
    const send = () => {
      const r = rectOf(el);
      const key = `${Math.round(r.x)},${Math.round(r.y)},${Math.round(r.w)},${Math.round(r.h)}`;
      if (key === last) return;
      last = key;
      commands.setRect(r);
    };
    send();
    const ro = new ResizeObserver(send);
    ro.observe(el);
    let frame = requestAnimationFrame(function tick() { send(); frame = requestAnimationFrame(tick); });
    return () => { ro.disconnect(); cancelAnimationFrame(frame); };
  }, [commands, read, state.popped_out, maximized]);

  // The native page is an OS view above this markup, so it shows only while a page is open in the
  // tab; the unmount cleanup hides it whenever the tab or the Workspace stops showing the browser.
  useEffect(() => {
    const show = state.url !== null && !state.popped_out;
    traceBrowser(`setVisible(${show}) url=${state.url ?? "none"} popped=${state.popped_out} read=${read}`);
    commands.setVisible(show);
    return () => commands.setVisible(false);
  }, [commands, state.url, state.popped_out]);  // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <BrowserToolbar browser={browser} maximized={maximized} onMaximize={onMaximize}
        onScreenshot={onScreenshot} onPickElement={onPickElement} />

      {ask ? (
        <div className="flex min-h-[38px] shrink-0 flex-wrap items-center gap-2 border-b border-[var(--v2-warn-edge)] bg-[var(--v2-warn-panel)] px-2.5 py-1.5">
          <span aria-hidden className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--v2-warn)]" />
          <span className="min-w-0 flex-1 text-v2-body text-[var(--v2-text-2)]">
            <span className="font-medium text-[var(--v2-text)]">{ask.label}</span> wants to {ask.kind === "evaluate" ? "run a script on" : "open"} <span className="v2-mono text-[var(--v2-text)]">{ask.host}</span>
          </span>
          <button type="button" className={LINE_BUTTON} onClick={() => commands.answer(ask.id, "once")}>Allow once</button>
          <button type="button" className={LINE_BUTTON} onClick={() => commands.answer(ask.id, "site")}>Allow this site</button>
          <button type="button" className={LINE_BUTTON_QUIET} onClick={() => commands.answer(ask.id, "deny")}>Not now</button>
        </div>
      ) : line && (line.kind === "agent" ? (
        <div className="v2-breathe flex h-[30px] shrink-0 items-center gap-2 border-b border-[var(--v2-accent-edge)] bg-[var(--v2-info-soft)] px-2.5">
          <span aria-hidden className="v2-pulse h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--v2-accent)]" />
          <span className="min-w-0 flex-1 truncate text-v2-body text-[var(--v2-text-2)]">
            <span className="font-medium text-[var(--v2-text)]">{line.label}</span> is using the browser · {line.action}
          </span>
          <button type="button" className={LINE_BUTTON} onClick={commands.takeOver}>Take over</button>
        </div>
      ) : (
        <div className="flex h-[30px] shrink-0 items-center gap-2 border-b border-[var(--v2-edge-2)] bg-[var(--v2-panel-2)] px-2.5">
          <span aria-hidden className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--v2-text-2)]" />
          <span className="min-w-0 flex-1 truncate text-v2-body text-[var(--v2-text-2)]">
            You have the browser{line.label ? <> · <span className="font-medium text-[var(--v2-text)]">{line.label}</span> is paused, waiting</> : null}
          </span>
          <button type="button" className={LINE_BUTTON} onClick={commands.giveBack}>Give back</button>
        </div>
      ))}

      <div ref={regionRef} data-testid="browser-region"
        className={`relative flex min-h-0 flex-1 flex-col overflow-hidden ${state.emulation ? "bg-[var(--v2-chrome)]" : "bg-[var(--v2-sunken)]"}`}>
        {state.popped_out ? (
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3">
            <div className="text-v2-base text-[var(--v2-muted)]">Open in its own window</div>
            <button type="button" className={LINE_BUTTON} onClick={commands.popOut}>Show</button>
          </div>
        ) : state.url === null ? (
          <div className="flex flex-col gap-4 p-7">
            <div className="text-v2-title font-semibold">Nothing open</div>
            <p className="m-0 max-w-[560px] text-v2-body leading-relaxed text-[var(--v2-muted)]">
              Links you click in chat open here, and so does the dev server when a seat starts one. Type an address above to browse yourself.
            </p>
            {previews.length > 0 && (
              <div className="flex flex-col gap-1.5">
                <div className="text-v2-micro font-semibold uppercase tracking-wider text-[var(--v2-muted)]">Previews in this project</div>
                {previews.map((p, i) => (
                  <button key={`${p.url}:${i}`} type="button" title={`Open ${p.url}`} onClick={() => commands.navigate(addressToUrl(p.url))}
                    className="v2-hover flex h-[34px] items-center gap-2.5 rounded-lg border border-dashed border-[var(--v2-edge-2)] bg-transparent px-2.5 text-left text-v2-body text-[var(--v2-text-2)]">
                    <span aria-hidden className={`h-1.5 w-1.5 shrink-0 rounded-full ${p.running ? "bg-[var(--v2-ok)]" : "bg-[var(--v2-faint)]"}`} />
                    <span className="v2-mono shrink-0">{p.url}</span>
                    <span className="min-w-0 flex-1 truncate text-[var(--v2-muted)]">{p.note}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        ) : (
          <div aria-label="The page" className="min-h-0 flex-1" />
        )}
      </div>

      {steps.length > 0 && !state.popped_out && (
        <div className="flex shrink-0 flex-col border-t border-[var(--v2-edge)]">
          <button type="button" aria-expanded={stepsOpen} onClick={() => setStepsOpen(o => !o)}
            className="v2-hover flex h-[30px] items-center gap-2 border-0 bg-transparent px-2.5 text-left text-v2-small text-[var(--v2-muted)]">
            {stepsOpen ? <ChevronDown size={12} aria-hidden /> : <ChevronRight size={12} aria-hidden />}
            Steps · {steps.length}
          </button>
          {stepsOpen && (
            <ol className="v2-mono m-0 flex max-h-40 list-none flex-col gap-0.5 overflow-y-auto px-2.5 pb-2.5 pl-7 text-v2-small text-[var(--v2-muted)]">
              {steps.slice(-20).map((step, i) => (
                <li key={`${step.at}-${i}`}>
                  <span className="text-[var(--v2-text-2)]">{step.label}</span> {step.action}{step.ok ? "" : " · failed"}
                </li>
              ))}
            </ol>
          )}
        </div>
      )}
    </div>
  );
}
