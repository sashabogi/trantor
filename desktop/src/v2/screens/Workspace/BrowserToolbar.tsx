import { useEffect, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { ArrowLeft, ArrowRight, Code2, Lock, PictureInPicture2, RotateCw, Smartphone, X } from "lucide-react";
import { IconButton } from "../../ui/IconButton";
import { PanelToggle } from "../../ui/PanelToggle";
import { useEscape } from "../../ui/useEscape";
import { addressToUrl, hostOf, zoomStep } from "./browserModel";
import { BrowserDeviceBar } from "./BrowserDeviceBar";
import { BrowserFindBar } from "./BrowserFindBar";
import { BrowserMoreMenu } from "./BrowserMoreMenu";
import { BrowserPageStrip } from "./BrowserPageStrip";
import { BrowserPanel, type BrowserPanelTab } from "./BrowserPanel";
import { BrowserSettings } from "./BrowserSettings";
import type { BrowserView } from "./useBrowser";

export function BrowserToolbar({ browser, maximized = false, onMaximize = () => {}, onScreenshot, onPickElement, onPutBack, narrow = false }: {
  browser: BrowserView;
  maximized?: boolean;
  onMaximize?: (maximized: boolean) => void;
  onScreenshot?: () => void;
  onPickElement?: () => void;
  onPutBack?: () => void;
  narrow?: boolean;
}) {
  const { state, commands, load } = browser;
  const [findOpen, setFindOpen] = useState(false);
  const [devicesOn, setDevicesOn] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [panelTab, setPanelTab] = useState<BrowserPanelTab | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  // Native child views paint above DOM popovers; the pop-out already has its own overlay webview.
  useEffect(() => {
    if (!browser.read || state.popped_out) return;
    commands.setVisible(state.url !== null && !moreOpen && panelTab === null && !settingsOpen);
    return () => commands.setVisible(false);
  }, [browser.read, commands, state.url, state.popped_out, moreOpen, panelTab, settingsOpen]);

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
  }, [commands, state.active_page, state.url, state.title, state.zoom]);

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

  return <>
      {(onPutBack || state.pages.length >= 2) && (
        <BrowserPageStrip pages={state.pages} activePage={state.active_page}
          onSelect={commands.selectPage} onClose={commands.closePage} onNew={() => commands.newPage(null)} />
      )}

      <div className={`flex shrink-0 items-center gap-1 border-b border-[var(--v2-edge)] px-2 ${onPutBack ? "h-10" : "py-1.5"}`}>
        <IconButton label="Back" title={state.can_back ? "Go back one page" : "Nothing to go back to"} size={28} disabled={!state.can_back} onClick={commands.back}><ArrowLeft size={14} aria-hidden /></IconButton>
        {!narrow && <IconButton label="Forward" title={state.can_forward ? "Go forward one page" : "Nothing to go forward to"} size={28} disabled={!state.can_forward} onClick={commands.forward}><ArrowRight size={14} aria-hidden /></IconButton>}
        <IconButton label="Reload" title="Reload the page" size={28} onClick={commands.reload}><RotateCw size={14} aria-hidden /></IconButton>
        <label className="flex h-7 min-w-0 flex-1 items-center gap-2 rounded-md border border-[var(--v2-edge)] bg-[var(--v2-side)] px-2.5">
          {state.url !== null && <Lock size={12} aria-hidden className="shrink-0 text-[var(--v2-ok)]" />}
          <input aria-label="Address" placeholder="Type an address or search" value={narrow && !focused && draft === null ? hostOf(state.url ?? "") : shown}
            onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
            className="v2-mono min-w-0 flex-1 border-0 bg-transparent text-v2-small text-[var(--v2-text-2)] outline-none"
            onChange={e => setDraft(e.target.value)}
            onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); submitAddress(); } }} />
        </label>
        {!narrow && <IconButton label="Inspect the page" title="Inspect the page (Web Inspector)" size={28} onClick={inspect}><Code2 size={14} aria-hidden /></IconButton>}
        {!narrow && (onPutBack && state.emulation ? (
          <button type="button" aria-label="Devices" title={`Device · ${state.emulation.name} ${state.emulation.w}×${state.emulation.h}`}
            aria-pressed={devicesOn} onClick={() => setDevicesOn(o => !o)}
            className="v2-hover inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border-0 bg-transparent px-2 text-[var(--v2-text-2)]">
            <Smartphone size={14} aria-hidden /><span className="v2-mono text-v2-small">{state.emulation.w}</span>
          </button>
        ) : <IconButton label="Devices" title="Device emulation" size={28} aria-pressed={devicesOn} onClick={() => setDevicesOn(o => !o)}><Smartphone size={14} aria-hidden /></IconButton>)}
        <span aria-hidden className="h-4 w-px shrink-0 bg-[var(--v2-edge-2)]" />
        {onPutBack ? (
          <button type="button" aria-label="Put back into the Workspace" title="Put back · the page returns to the Browser tab"
            className="v2-hover inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-[var(--v2-edge-2)] bg-transparent px-2 text-v2-small text-[var(--v2-text)]" onClick={onPutBack}>
            <PictureInPicture2 size={14} aria-hidden />{!narrow && "Put back"}
          </button>
        ) : <>
        {/* #14512: the Focus icon from the panel-toggle language; the fill means maximized. */}
        {maximized
          ? <PanelToggle side="focus" open tooltip="Restore" onToggle={() => onMaximize(false)} />
          : <PanelToggle side="focus" open={false} tooltip="Maximize the browser" onToggle={() => onMaximize(true)} />}
        <IconButton label="Pop out into its own window" title="Pop out into its own window" size={28} onClick={commands.popOut}><PictureInPicture2 size={14} aria-hidden /></IconButton>
        </>}
        <span className="relative inline-flex">
          <BrowserMoreMenu maxHeight={onPutBack ? 560 : undefined} open={moreOpen} onOpen={() => { setPanelTab(null); setSettingsOpen(false); setMoreOpen(true); }} onClose={() => setMoreOpen(false)} state={state}
            onForward={narrow ? commands.forward : undefined} onInspect={narrow ? inspect : undefined}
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

      {notice !== null && (
        <div className="flex min-h-[30px] shrink-0 items-center gap-2 border-b border-[var(--v2-warn-edge)] bg-[var(--v2-warn-panel)] px-2.5 py-1" role="alert">
          <span aria-hidden className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--v2-warn)]" />
          <span className="min-w-0 flex-1 text-v2-small text-[var(--v2-text-2)]">{notice}</span>
          <IconButton label="Dismiss the notice" title="Dismiss the notice" size={18} onClick={() => setNotice(null)}><X size={11} aria-hidden /></IconButton>
        </div>
      )}

      {findOpen && <BrowserFindBar key={`${state.project}:${state.active_page}:${state.url}`} onFind={commands.find} onClose={closeFind} />}

      {devicesOn && <BrowserDeviceBar device={state.emulation} onEmulate={commands.emulate} onFit={() => commands.emulate(null)} onDone={doneDevices} />}

  </>;
}
