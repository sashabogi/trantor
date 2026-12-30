import type { DesignCapture } from "./browserDesign";
import { BrowserStart } from "./BrowserStart";
import type { HubClient } from "../../../shared/api/client";
import { StoppedPreview } from "./StoppedPreview";
import { CHECKOUT_SEAT, type SeatPreview } from "./previewStore";
import type { SeatView } from "./seatModel";
import { PreviewHeader } from "./PreviewHeader";
import type { PreviewDock } from "./usePreviewDock";
import { BrowserDesignMode } from "./BrowserDesignMode";
import { StatusGlyph } from "../../ui/StatusGlyph";
import { Icon as UIIcon } from "../../ui/Icon";
import { invoke } from "@tauri-apps/api/core";
// The Browser tab: the project's shared page host — address bar, the line that says who is driving,
// and the placeholder the native webview covers (#14489 contract, #14505). Wave 2 (#14516) adds the
// page strip (D), the Inspector and Devices buttons, the More menu, the find bar, the device bar and
// the history/favorites/permissions panel (F); every action is one Tauri command.
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { addressToUrl, drivingLine, rectOf, type BrowserPreview } from "./browserModel";
import { BrowserFailurePage } from "./BrowserFailurePage";
import { BrowserToolbar } from "./BrowserToolbar";
import { pageCovered } from "./browserCover";
import { useBrowser } from "./useBrowser";
import { browserHasPage } from "./tabState";

/** #14549: what the tab asked the native page to do, in the app log (one line per change). */
const traceBrowser = (line: string): void => { void invoke("app_log", { line: `browser tab ${line}` }).catch(() => {}); };

/** How often the region's place is read while it rests, and how many unmoved frames end a move. */
const MOVE_CHECK_MS = 100;
const SETTLED_FRAMES = 12;

const LINE_BUTTON = "v2-hover inline-flex h-[22px] shrink-0 items-center rounded-md border border-[var(--v2-edge-2)] bg-transparent px-2 text-v2-small font-medium text-[var(--v2-text)]";
const LINE_BUTTON_QUIET = "v2-hover inline-flex h-[22px] shrink-0 items-center rounded-md border-0 bg-transparent px-2 text-v2-small text-[var(--v2-muted)]";

/** A page whose server discovery never saw run: only the main session can be asked to start it. */
const unownedPreview = (url: string): SeatPreview =>
  ({ url, seat: CHECKOUT_SEAT, label: "main checkout", tool: "dev server", started: 0, note: "", running: false, offered: false });

export function BrowserTab({ client, project, maximized = false, onMaximize, previews = [], onScreenshot, onPickElement, onLoadingChange, dock, owner, sidePreview = false, focusAddress, onDesignMode, onDesignDraft, onCardCreated, onSites, onClose, sharedPlacement = false }: {
  sharedPlacement?: boolean;
  onClose?: () => void;
  focusAddress?: number;
  onDesignMode?: () => void;
  onDesignDraft?: (capture: DesignCapture, note: string) => void;
  onCardCreated?: (id: number, title: string) => void;
  onSites?: () => void;
  project: string;
  sidePreview?: boolean;
  dock?: PreviewDock;
  owner?: SeatView;
  client?: HubClient;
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
  // A passive preview must not create a blank native page on every project visit.
  const emptyPreview = sidePreview && !browserHasPage(state);
  const stopped = dock?.active?.running === false ? dock.active : undefined;
  const serverDown = !!stopped;
  const controls = emptyPreview ? { ...browser, commands: { ...commands, navigate: commands.newPage } } : browser;
  const activePage = state.pages.find(page => page.id === state.active_page);
  const failure = activePage?.error;
  const loading = activePage?.loading ?? state.loading;
  useEffect(() => { onLoadingChange?.(loading); }, [onLoadingChange, loading]);
  const [stepsOpen, setStepsOpen] = useState(false);
  const [sitesOpen, setSitesOpen] = useState(false);
  const [overlayOpen, setOverlayOpen] = useState(false);
  const regionRef = useRef<HTMLDivElement | null>(null);
  const openedRef = useRef<{ project: string; result: Promise<boolean> } | null>(null);
  const [openedProject, setOpenedProject] = useState<string | null>(null);
  const slotReady = openedProject === project;
  const line = drivingLine(state);

  // The region is where the native page sits: once the state is known, open the browser into it
  // once, then follow every resize (a column drag, a maximize) with the fresh rect. Moves that
  // resize nothing re-run this when the pop-out returns the page, the column maximizes, or a page
  // appears after the tab did: that page was made without knowing where it goes (#18965).
  useEffect(() => {
    const el = regionRef.current;
    if (!read || !el || state.popped_out || emptyPreview || serverDown) return;
    let alive = true;
    if (openedRef.current?.project !== project) {
      const r = rectOf(el);
      traceBrowser(`open rect=${Math.round(r.x)},${Math.round(r.y)},${Math.round(r.w)}x${Math.round(r.h)} url=${state.url ?? "none"}`);
      openedRef.current = { project, result: commands.open(r) };
    }
    void openedRef.current.result.then(ok => { if (alive && ok) setOpenedProject(project); });
    // The native page does not move with the DOM: a banner or the seat strip shifting the region
    // without resizing it left the page covering the address bar. #14997: a frame callback that
    // never stopped kept the page drawing sixty times a second with nothing moving. The region is
    // now read ten times a second, and every frame only while it is actually moving.
    let last = "";
    const send = () => {
      const r = rectOf(el);
      const key = `${Math.round(r.x)},${Math.round(r.y)},${Math.round(r.w)},${Math.round(r.h)}`;
      if (key === last) return false;
      last = key;
      commands.setRect(r);
      return true;
    };
    let frame = 0;
    let still = 0;
    const follow = () => {
      frame = 0;
      still = send() ? 0 : still + 1;
      if (still < SETTLED_FRAMES) frame = requestAnimationFrame(follow);
    };
    const check = () => {
      if (document.hidden || !send() || frame) return;
      still = 0;
      frame = requestAnimationFrame(follow);
    };
    send();
    const ro = new ResizeObserver(check);
    ro.observe(el);
    const watch = setInterval(check, MOVE_CHECK_MS);
    return () => { alive = false; ro.disconnect(); clearInterval(watch); if (frame) cancelAnimationFrame(frame); };
  }, [commands, project, read, state.popped_out, maximized, emptyPreview, serverDown, state.pages.length]);

  // App dialogs, palettes and menus are portals elsewhere in the document, so look for them.
  const [covered, setCovered] = useState(false);
  useLayoutEffect(() => {
    const el = regionRef.current;
    if (!el || state.popped_out || emptyPreview) return;
    const check = () => setCovered(pageCovered(el));
    check();
    const watch = setInterval(check, MOVE_CHECK_MS);
    return () => clearInterval(watch);
  }, [project, state.popped_out, emptyPreview]);

  // Native pages paint above HTML; hide this tab's page while anything else needs the space.
  const show = slotReady && state.url !== null && !state.popped_out && !overlayOpen && !covered && !sitesOpen && !failure && !serverDown;
  // Release the native page before React removes its region and chat fills the space.
  useLayoutEffect(() => () => commands.setVisible(false), [commands]);
  useEffect(() => {
    traceBrowser(`setVisible(${show}) url=${state.url ?? "none"} popped=${state.popped_out} overlay=${overlayOpen} covered=${covered}`);
    commands.setVisible(show);
  }, [commands, show, state.url, state.popped_out, overlayOpen, covered]);

  const toolbar = (designToggle?: ReactNode) => <BrowserToolbar sharedPlacement={sharedPlacement} onClose={onClose} designToggle={designToggle} onHome={() => setSitesOpen(open => !open)} focusAddress={focusAddress} browser={controls} narrow={sidePreview && !maximized} sidePreview={sidePreview} maximized={maximized} onMaximize={onMaximize}
    onScreenshot={onScreenshot} onPickElement={onPickElement} onOverlayChange={setOverlayOpen} />;

  return (
    <div data-side-preview={sidePreview || undefined} className="flex min-h-0 flex-1 flex-col">
      {dock && <div className="flex h-8 shrink-0 items-center border-b border-[var(--v2-edge)] px-2"><PreviewHeader dock={dock} /></div>}
      {dock?.error && <div role="alert" className="p-2 text-v2-small text-[var(--v2-bad)]">{dock.error}</div>}
      {client && !emptyPreview ? <BrowserDesignMode onEnabled={onDesignMode} onDraft={onDesignDraft} onCardCreated={onCardCreated} key={project} renderToolbar={toolbar} client={client} project={project} page={state.active_page} url={state.url} loading={loading} available={slotReady && read && !activePage?.restored && state.project === project && !state.popped_out && !overlayOpen && !sitesOpen && !failure && !serverDown} /> : toolbar()}


      {ask ? (
        <div className="flex min-h-[38px] shrink-0 flex-wrap items-center gap-2 border-b border-[var(--v2-warn-edge)] bg-[var(--v2-warn-panel)] px-2.5 py-1.5">
          <StatusGlyph status="needs" size={14} />
          <span className="min-w-0 flex-1 text-v2-body text-[var(--v2-text-2)]">
            <span className="font-medium text-[var(--v2-text)]">{ask.label}</span> wants to {ask.kind === "evaluate" ? "run a script on" : "open"} <span className="v2-mono text-[var(--v2-text)]">{ask.host}</span>
          </span>
          <button type="button" className={LINE_BUTTON} onClick={() => commands.answer(ask.id, "once")}>Allow once</button>
          <button type="button" className={LINE_BUTTON} onClick={() => commands.answer(ask.id, "site")}>Allow this site</button>
          <button type="button" className={LINE_BUTTON_QUIET} onClick={() => commands.answer(ask.id, "deny")}>Not now</button>
        </div>
      ) : line && (line.kind === "agent" ? (
        <div className="v2-breathe flex h-[30px] shrink-0 items-center gap-2 border-b border-[var(--v2-accent-edge)] bg-[var(--v2-info-soft)] px-2.5">
          <StatusGlyph status="working" size={14} />
          <span className="min-w-0 flex-1 truncate text-v2-body text-[var(--v2-text-2)]">
            <span className="font-medium text-[var(--v2-text)]">{line.label}</span> is using the browser · {line.action}
          </span>
          <button type="button" className={LINE_BUTTON} onClick={commands.takeOver}>Take over</button>
        </div>
      ) : (
        <div className="flex h-[30px] shrink-0 items-center gap-2 border-b border-[var(--v2-edge-2)] bg-[var(--v2-panel-2)] px-2.5">
          <StatusGlyph status="idle" size={14} />
          <span className="min-w-0 flex-1 truncate text-v2-body text-[var(--v2-text-2)]">
            You have the browser{line.label ? <> · <span className="font-medium text-[var(--v2-text)]">{line.label}</span> is paused, waiting</> : null}
          </span>
          <button type="button" className={LINE_BUTTON} onClick={commands.giveBack}>Give back</button>
        </div>
      ))}

      <div ref={regionRef} data-testid="browser-region"
        className={`relative flex min-h-0 flex-1 flex-col overflow-hidden ${state.emulation ? "bg-[var(--v2-chrome)]" : "bg-[var(--v2-sunken)]"}`}>
        {stopped && client ? (
          <StoppedPreview key={stopped.seat + stopped.url} project={project} client={client} preview={stopped} owner={owner} />
        ) : state.popped_out ? (
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3">
            <div className="text-v2-base text-[var(--v2-muted)]">Open in its own window</div>
            <button type="button" className={LINE_BUTTON} onClick={commands.popOut}>Show</button>
          </div>
        ) : failure?.stopped && client ? (
          <StoppedPreview key={failure.url} project={project} client={client} preview={unownedPreview(failure.url)} message={failure.reason} owner={owner} onRetry={() => commands.navigate(failure.url)} />
        ) : failure ? (
          <BrowserFailurePage failure={failure} onRetry={() => commands.navigate(failure.url)} />
        ) : state.url === null || sitesOpen ? (
          <div className="flex min-h-0 flex-col gap-4 overflow-y-auto p-7">
            <BrowserStart project={project} previews={previews} load={browser.load} onNavigate={url => { setSitesOpen(false); controls.commands.navigate(url); }} onSites={onSites} />
            <p className="m-0 max-w-[560px] text-v2-body leading-relaxed text-[var(--v2-muted)]">
              Links you click in chat open here, and so does the dev server when a seat starts one. Type an address above to browse yourself.
            </p>
            {previews.length > 0 && (
              <div className="flex flex-col gap-1.5">
                <div className="text-v2-micro font-semibold uppercase tracking-wider text-[var(--v2-muted)]">Previews in this project</div>
                {previews.map((p, i) => (
                  <button key={`${p.url}:${i}`} type="button" title={`Open ${p.url}`} onClick={() => controls.commands.navigate(addressToUrl(p.url))}
                    className="v2-hover flex h-[34px] items-center gap-2.5 rounded-lg border border-dashed border-[var(--v2-edge-2)] bg-transparent px-2.5 text-left text-v2-body text-[var(--v2-text-2)]">
                    <StatusGlyph status={p.running ? "working" : "idle"} size={12} />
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
            {stepsOpen ? <UIIcon icon={ChevronDown} size={12} aria-hidden /> : <UIIcon icon={ChevronRight} size={12} aria-hidden />}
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
