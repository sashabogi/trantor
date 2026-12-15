import type { ILink, ILinkProvider, Terminal } from "@xterm/xterm";
import { tokenize, type Link } from "../../shared/linkify";
import { openLink, openLinkDeps } from "../../v2/shell/openLink";
import { plainDragEnabled } from "./terminalSettings";

export const TERMINAL_SELECTION_OPTIONS = { macOptionClickForcesSelection: true };

/** Both terminals live in Workspace, whose open-intent watcher reveals the document. */
export function openTerminalLink(project: string, link: Link, agent?: string) {
  return openLink(project, link, openLinkDeps(() => {}), agent === "orchestrator" ? undefined : agent);
}

/** Map text offsets back to cells, including wide characters and wrapped URLs. */
export function terminalLinkProvider(term: Pick<Terminal, "buffer">, open: (link: Link) => void): ILinkProvider {
  return {
    provideLinks(y, callback) {
      const buffer = term.buffer.active;
      let first = y - 1;
      while (first > 0 && buffer.getLine(first)?.isWrapped) first--;
      let last = y - 1;
      while (buffer.getLine(last + 1)?.isWrapped) last++;
      let text = "";
      const cells: Array<{ x: number; y: number }> = [];
      for (let row = first; row <= last; row++) {
        const line = buffer.getLine(row);
        if (!line) continue;
        for (let col = 0; col < line.length; col++) {
          const cell = line.getCell(col);
          if (!cell || cell.getWidth() === 0) continue;
          const chars = cell.getChars() || " ";
          for (let i = 0; i < chars.length; i++) cells.push({ x: col + 1, y: row + 1 });
          text += chars;
        }
      }
      const links: ILink[] = [];
      let offset = 0;
      for (const segment of tokenize(text)) {
        const label = "text" in segment ? segment.text : segment.link.label;
        if ("link" in segment && (segment.link.kind === "url" || segment.link.kind === "path")) {
          const start = cells[offset];
          const end = cells[offset + label.length - 1];
          if (start && end && start.y <= y && end.y >= y) {
            links.push({ text: label, range: { start, end }, activate: (event) => {
              // A modifier avoids opening a link while selecting its text.
              if (event.metaKey || event.ctrlKey) { event.preventDefault(); open(segment.link); }
            } });
          }
        }
        offset += label.length;
      }
      callback(links);
    },
  };
}

/** Force xterm's own selection gesture, so double-click and drag share its selection model. */
export function forcePlainDrag(event: MouseEvent, tracking: boolean, enabled = plainDragEnabled(), mac = /Mac|iPhone|iPad|iPod/.test(navigator.platform)) {
  if (!enabled || !tracking || event.button !== 0) return;
  // xterm uses Option on macOS and Shift elsewhere. This affects only this DOM event.
  Object.defineProperty(event, mac ? "altKey" : "shiftKey", { value: true });
}

export function terminalDataAllowed(data: string): boolean {
  // Mouse reports can also be emitted by hover tracking, without a preceding mousedown.
  return !plainDragEnabled() || !/^(?:\x1b\[M[\s\S]{3}|\x1b\[<\d+;\d+;\d+[mM]|\x1b\[\d+;\d+;\d+M)$/.test(data);
}

export function copyTerminalSelection(event: KeyboardEvent, selection: string, copy: (text: string) => Promise<void> = text => navigator.clipboard.writeText(text)): boolean {
  if (!event.metaKey || event.ctrlKey || event.altKey || event.key.toLowerCase() !== "c" || !selection) return false;
  if (event.type === "keydown") {
    event.preventDefault();
    void copy(selection).catch(() => {});
  }
  return true;
}

export function attachTerminalInteraction(term: Terminal, host: HTMLElement, project: string, agent?: string) {
  const down = (event: MouseEvent) => forcePlainDrag(event, term.modes.mouseTrackingMode !== "none");
  host.addEventListener("mousedown", down, true);
  // Reasserting the current mouse protocol makes xterm 5 disable selection again,
  // clearing even a drag in progress. Leave real changes and compound DECSETs intact.
  const tracking = new Map([[9, "x10"], [1000, "vt200"], [1002, "drag"], [1003, "any"]]);
  const repeat = term.parser.registerCsiHandler({ prefix: "?", final: "h" }, params =>
    params.length === 1 && !Array.isArray(params[0]) && tracking.get(params[0]) === term.modes.mouseTrackingMode);

  // In any-motion mode xterm treats hover reports as user input, clearing the selection
  // before onData can filter them. Let the screen's linkifier run before the root reporter.
  const screen = term.element?.querySelector<HTMLElement>(".xterm-screen");
  const hover = (event: MouseEvent) => {
    if (!event.buttons && term.modes.mouseTrackingMode === "any" && term.hasSelection()) event.stopPropagation();
  };
  screen?.addEventListener("mousemove", hover);
  term.attachCustomWheelEventHandler(event => {
    if (!plainDragEnabled()) return true;
    event.preventDefault();
    term.scrollLines(Math.sign(event.deltaY) * (event.deltaMode === 2 ? term.rows : 3));
    return false;
  });
  const links = term.registerLinkProvider(terminalLinkProvider(term, link => {
    void openTerminalLink(project, link, agent).catch(() => {});
  }));
  return () => {
    host.removeEventListener("mousedown", down, true);
    screen?.removeEventListener("mousemove", hover);
    repeat.dispose();
    links.dispose();
  };
}
