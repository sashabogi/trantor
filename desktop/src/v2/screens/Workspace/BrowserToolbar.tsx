import { StatusGlyph } from "../../ui/StatusGlyph";
import { Icon as UIIcon } from "../../ui/Icon";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { ArrowLeft, ArrowRight, Globe, Code2, Lock, PictureInPicture2, RotateCw, X } from "lucide-react";
import { Button } from "../../ui/Button";
import { IconButton } from "../../ui/IconButton";
import { useEscape } from "../../ui/useEscape";
import { addressToUrl, hostOf, zoomStep } from "./browserModel";
import { useContainerWidth } from "./layoutState";
import { CaptureDenied, CaptureStop, capturingPage } from "./BrowserCapture";
import { BrowserDeviceControl } from "./BrowserDeviceControl";
import { BrowserDeviceBar } from "./BrowserDeviceBar";
import { BrowserFindBar } from "./BrowserFindBar";
import { BrowserMoreMenu } from "./BrowserMoreMenu";
import { BrowserPageStrip } from "./BrowserPageStrip";
import { BrowserPanel, type BrowserPanelTab } from "./BrowserPanel";
import { BrowserSettings } from "./BrowserSettings";
import type { BrowserView } from "./useBrowser";

export function BrowserToolbar({ browser, maximized = false, onMaximize = () => {}, onScreenshot, onPickElement, onPutBack, onOverlayChange, narrow = false, sidePreview = false, focusAddress = 0, onHome, designToggle, onClose, sharedPlacement = false }: {
  sharedPlacement?: boolean;
  onClose?: () => void;
  designToggle?: ReactNode;
  onHome?: () => void;
  focusAddress?: number;
  browser: BrowserView;
  sidePreview?: boolean;
  maximized?: boolean;
  onMaximize?: (maximized: boolean) => void;
  onScreenshot?: () => void;
  onPickElement?: () => void;
  onPutBack?: () => void;
  onOverlayChange?: (open: boolean) => void;
  narrow?: boolean;
}) {
  const { state, commands, load } = browser;
  const toolbar = useRef<HTMLDivElement>(null);
  const toolbarWidth = useContainerWidth(toolbar);
  const compact = narrow || toolbarWidth < 900;
  const capturing = capturingPage(state);
  // Stop has to fit a narrow column, so the address gives up the room
  const tight = compact && capturing !== undefined;
  const address = useRef<HTMLInputElement>(null);
  useEffect(() => { if (focusAddress) { address.current?.focus(); address.current?.select(); } }, [focusAddress]);
  const [findOpen, setFindOpen] = useState(false);
  const [devicesOn, setDevicesOn] = useState(false);
  const [deviceMenuOpen, setDeviceMenuOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [panelTab, setPanelTab] = useState<BrowserPanelTab | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const overlayOpen = deviceMenuOpen || moreOpen || panelTab !== null || settingsOpen;
  // The tab hides its native page for popovers; the pop-out has its own overlay webview.
  useEffect(() => {
    onOverlayChange?.(overlayOpen);
    return () => onOverlayChange?.(false);
  }, [onOverlayChange, overlayOpen]);

  // Esc serves whoever is on top: the find bar, then the popovers, then the maximize restore.
  useEscape(() => {
    if (findOpen) { setFindOpen(false); commands.findClear(); return; }
    if (moreOpen || panelTab !== null || settingsOpen) return;
    onMaximize(false);
  }, maximized || findOpen || moreOpen || panelTab !== null || settingsOpen);
  const [draft, setDraft] = useState<string | null>(null);
  const shown = draft ?? state.url ?? "";
  const [focused, setFocused] = useState(false);
  // The Browser tab's own chords (#14516): they live only while this tab is mounted, so another
  // tab's terminal never sees them. Emulation letterboxing keeps the whole region as the rect.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (!e.metaKey || e.altKey || e.ctrlKey) return;
      if (sidePreview && (!(e.target instanceof Element) || !e.target.closest("[data-side-preview]"))) return;
      const key = e.key.toLowerCase();
      if (key === "t") { e.preventDefault(); commands.newPage(null); }
      else if (key === "w") { e.preventDefault(); if (state.active_page) commands.closePage(state.active_page); }
      else if (key === "d") { e.preventDefault(); if (state.url) void commands.favoriteToggle(state.url, state.title); }
      else if (key === "f") { e.preventDefault(); setFindOpen(true); }
      else if (key === "y") { e.preventDefault(); setSettingsOpen(false); setMoreOpen(false); setPanelTab("history"); }
      else if (key === "m" && e.shiftKey) { e.preventDefault(); setDevicesOn(o => !o); }
      // #14598: zoom like a normal browser (inside the page, the page's own key hook does this)
      else if (key === "=" || key === "+") { e.preventDefault(); commands.zoom(zoomStep(state.zoom, 1)); }
      else if (key === "-") { e.preventDefault(); commands.zoom(zoomStep(state.zoom, -1)); }
      else if (key === "0") { e.preventDefault(); commands.zoom(null); }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [commands, state.active_page, state.url, state.title, state.zoom, sidePreview]);

  const submitAddress = () => {
    const url = addressToUrl(shown);
    if (url !== "") { commands.navigate(url); setDraft(null); }
  };
  const openExternal = () => { if (state.url) void openUrl(state.url).catch(() => {}); };
  const inspect = () => { void commands.inspect().then(err => setNotice(err ? `The Inspector could not open: ${err}` : null)); };
  const userAgent = (preset: string) => { void commands.setUserAgent(preset).then(err => setNotice(err ? `Could not change the user agent: ${err}` : null)); };
  const clearStorage = () => {
    setNotice("Clearing browsing data…");
    void commands.clearStorage().then(err => setNotice(err ? `Could not clear browsing data: ${err}` : "Browsing data cleared for this project. Open pages reloaded."));
  };
  const closeFind = () => { setFindOpen(false); commands.findClear(); };
  const doneDevices = () => { commands.emulate(null); setDevicesOn(false); };
  const navigateFromPanel = (url: string) => { setPanelTab(null); commands.navigate(url); };

  const devices = <BrowserDeviceControl onOverlayChange={setDeviceMenuOpen} device={state.emulation} narrow={compact}
    align={compact ? "left" : "right"} onChange={commands.emulate} />;

  return <>
      {!onPutBack && !sharedPlacement && <div aria-label="Browser placement" className="flex shrink-0 items-center gap-1 border-b border-[var(--v2-edge)] px-2 py-1">
        {compact ? devices : <span className="text-v2-small text-[var(--v2-muted)]">Browser</span>}
        <span className="flex-1" />
        <Button size="sm" aria-label="Side browser" aria-pressed={!maximized} onClick={() => onMaximize(false)}>Side</Button>
        <Button size="sm" aria-label="Wide browser" aria-pressed={maximized} onClick={() => onMaximize(true)}>Wide</Button>
        {onClose && <IconButton label="Close browser" title="Close browser" size={28} onClick={onClose}><UIIcon icon={X} size={14} aria-hidden /></IconButton>}
      </div>}
      {(onPutBack || state.pages.length >= 2) && (
        <BrowserPageStrip pages={state.pages} activePage={state.active_page}
          onSelect={commands.selectPage} onClose={commands.closePage} onNew={() => commands.newPage(null)} />
      )}

      <div ref={toolbar} data-browser-toolbar data-toolbar-layout={compact ? "compact" : "full"} className={`@container/browser-toolbar flex shrink-0 items-center gap-1 border-b border-[var(--v2-edge)] px-2 ${onPutBack ? "h-10" : "py-1.5"}`}>
        <IconButton label="Back" title={state.can_back ? "Go back one page" : "Nothing to go back to"} size={28} disabled={!state.can_back} onClick={commands.back}><UIIcon icon={ArrowLeft} size={14} aria-hidden /></IconButton>
        {!compact && <IconButton label="Forward" title={state.can_forward ? "Go forward one page" : "Nothing to go forward to"} size={28} disabled={!state.can_forward} onClick={commands.forward}><UIIcon icon={ArrowRight} size={14} aria-hidden /></IconButton>}
        <IconButton label="Reload" title="Reload the page" size={28} onClick={commands.reload}><UIIcon icon={RotateCw} size={14} aria-hidden /></IconButton>
        {onHome && !compact && <IconButton label="Project sites and recent pages" title="Sites" size={28} onClick={onHome}><UIIcon icon={Globe} size={14} aria-hidden /></IconButton>}
        {capturing && <CaptureStop page={capturing} onStop={commands.captureStop} />}
        <label style={{ minWidth: tight ? 132 : 202 }} className="flex h-7 flex-1 items-center gap-2 rounded-md border border-[var(--v2-edge)] bg-[var(--v2-side)] px-2.5">
          {state.url !== null && <UIIcon icon={Lock} size={12} aria-hidden className="shrink-0 text-[var(--v2-ok)]" />}
          <input ref={address} style={{ minWidth: tight ? 90 : 160 }} aria-label="Address" placeholder="Type an address or search" value={compact && !focused && draft === null ? hostOf(state.url ?? "") : shown}
            onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
            className="v2-mono min-w-0 flex-1 border-0 bg-transparent text-v2-small text-[var(--v2-text-2)] outline-none"
            onChange={e => setDraft(e.target.value)}
            onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); submitAddress(); } }} />
        </label>
        {!compact && <IconButton label="Inspect the page" title="Inspect the page (Web Inspector)" size={28} onClick={inspect}><UIIcon icon={Code2} size={14} aria-hidden /></IconButton>}
        {(!compact || sharedPlacement) && devices}
        {onPutBack && !compact && state.emulation && <span title={`${state.emulation.name} ${state.emulation.w}×${state.emulation.h}`} className="v2-mono text-v2-small">{state.emulation.w}</span>}
        {!compact && designToggle}
        {!compact && <span aria-hidden className="h-4 w-px shrink-0 bg-[var(--v2-edge-2)]" />}
        {!compact && (onPutBack ? (
          <Button size="sm" aria-label="Put back into the Workspace" title="Put back · the page returns to the Browser tab" onClick={onPutBack}
            icon={<UIIcon icon={PictureInPicture2} size={14} aria-hidden />}>{narrow ? null : "Put back"}</Button>
        ) : <>
        <IconButton label="Pop out into its own window" title="Pop out into its own window" size={28} onClick={commands.popOut}><UIIcon icon={PictureInPicture2} size={14} aria-hidden /></IconButton>
        </>)}
        <span className="relative inline-flex">
          <BrowserMoreMenu maxHeight={onPutBack ? 560 : undefined} open={moreOpen} onOpen={() => { setPanelTab(null); setSettingsOpen(false); setMoreOpen(true); }} onClose={() => setMoreOpen(false)} state={state}
            onForward={compact ? commands.forward : undefined} onInspect={compact ? inspect : undefined}
            onHome={compact ? onHome : undefined} onPopOut={compact && !onPutBack ? commands.popOut : undefined}
            onPutBack={compact ? onPutBack : undefined}
            extraControls={compact && (onPutBack || designToggle) ? <>{onPutBack && devices}{designToggle}</> : undefined}
            onNewPage={() => commands.newPage(null)}
            onClosePage={() => { if (state.active_page) commands.closePage(state.active_page); }}
            onZoom={commands.zoom} onUserAgent={userAgent}
            onFind={() => setFindOpen(true)} onDevices={() => setDevicesOn(o => !o)}
            onPanel={tab => { setMoreOpen(false); setPanelTab(tab); }}
            onSettings={() => { setPanelTab(null); setSettingsOpen(true); }}
            onFavorite={() => { if (state.url) void commands.favoriteToggle(state.url, state.title); }}
            onClearStorage={clearStorage}
            onScreenshot={() => onScreenshot?.()} onPickElement={() => onPickElement?.()} onOpenExternal={openExternal} />
          {panelTab !== null && (
            <BrowserPanel key={`${state.project}:${panelTab}`} tab={panelTab} onTab={setPanelTab} load={load}
              onNavigate={navigateFromPanel} onRevoke={commands.permissionRevoke} onClose={() => setPanelTab(null)} />
          )}
          {settingsOpen && <BrowserSettings state={state} onUserAgent={userAgent} onZoom={commands.zoom}
            onFit={() => commands.emulate(null)} onClose={() => setSettingsOpen(false)} />}
        </span>
      </div>

      <CaptureDenied denied={state.device_denied} commands={commands} />

      {notice !== null && (
        <div className="flex min-h-[30px] shrink-0 items-center gap-2 border-b border-[var(--v2-warn-edge)] bg-[var(--v2-warn-panel)] px-2.5 py-1" role="alert">
          <StatusGlyph status="needs" size={14} />
          <span className="min-w-0 flex-1 text-v2-small text-[var(--v2-text-2)]">{notice}</span>
          <IconButton label="Dismiss the notice" title="Dismiss the notice" size={18} onClick={() => setNotice(null)}><UIIcon icon={X} size={12} aria-hidden /></IconButton>
        </div>
      )}

      {findOpen && <BrowserFindBar key={`${state.project}:${state.active_page}:${state.url}`} onFind={commands.find} onClose={closeFind} />}

      {devicesOn && <BrowserDeviceBar device={state.emulation} onEmulate={commands.emulate} onFit={() => commands.emulate(null)} onDone={doneDevices} />}

  </>;
}
