import React from "react";
import ReactDOM from "react-dom/client";
import { listen } from "@tauri-apps/api/event";
import { restoreWorkspace } from "./v2/shell/hangRecovery";
import { windowProject } from "./v2/shell/projectWindow";
import "./styles.css";

const browserProject = new URLSearchParams(window.location.search).get("browser-bar");
if (browserProject === null) {
  // #6094 acceptance drill: the Rust shell emits `ask-drill` when TRANTOR_ASK_DRILL=<project> is
  // set, and the drill drives the real Chat path headlessly (see askDrill.ts). Inert otherwise.
  void listen<string>("ask-drill", async ev => {
    const { runAskDrill } = await import("./features/chat/askDrill");
    await runAskDrill(ev.payload);
  });
  // #6317 acceptance drill: `key-drill` fires when TRANTOR_KEY_DRILL=post|throw is set (with the
  // TRANTOR_KEY_DRILL_PROJECT to stage in the payload), and the drill has Rust post a real
  // right-arrow through AppKit at three focus targets (keyDrill.ts).
  void listen<string>("key-drill", async ev => {
    const { parseKeyDrillPayload, runKeyDrill } = await import("./features/workspace/keyDrill");
    await runKeyDrill(parseKeyDrillPayload(ev.payload));
  });
  // #6668 acceptance drill: `handoff-drill` fires when TRANTOR_HANDOFF_DRILL=<project> is set, and
  // the drill opens that project's Chat on a bare-shell pane and proves no handoff fires.
  void listen<string>("handoff-drill", async ev => {
    const { runHandoffDrill } = await import("./features/chat/handoffDrill");
    await runHandoffDrill(ev.payload);
  });

  try { localStorage.removeItem("trantor.ui"); } catch {}
}
const ShellV2 = React.lazy(async () => {
  const [shell, recovery] = await Promise.all([import("./v2/ShellV2"), restoreWorkspace(windowProject())]);
  return { default: () => <shell.ShellV2 recovery={recovery} /> };
});
const BrowserBar = React.lazy(() => import("./v2/screens/Workspace/BrowserBar").then(m => ({ default: m.BrowserBar })));
ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode><React.Suspense fallback={null}>{browserProject !== null ? <BrowserBar project={browserProject} /> : <ShellV2 />}</React.Suspense></React.StrictMode>
);
