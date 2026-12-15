import { useState } from "react";

export function TerminalSelectionHint() {
  const [visible, setVisible] = useState(() => localStorage.getItem("trantor.terminal.selection-hint") !== "seen");
  if (!visible) return null;
  const modifier = /Mac|iPhone|iPad|iPod/.test(navigator.platform) ? "Option" : "Shift";
  return <div className="absolute bottom-1 left-2 z-10 flex items-center gap-2 text-v2-small text-[var(--v2-muted)]">
    <span>Hold {modifier} to select · {modifier === "Option" ? "Cmd" : "Ctrl"}-click to open links</span>
    <button type="button" aria-label="Dismiss terminal selection hint" onClick={() => {
      localStorage.setItem("trantor.terminal.selection-hint", "seen");
      setVisible(false);
    }}>Got it</button>
  </div>;
}
