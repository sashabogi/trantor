// @vitest-environment happy-dom
import { act, useRef } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { mockIPC, clearMocks } from "@tauri-apps/api/mocks";
import { ComposerAdapter } from "../../v2/screens/Workspace/ComposerAdapter";
import { useChatInput, draftSlots, type ChatBinding } from "../chat/composerDraft";
import { sendLiveMessage } from "./actions";
import { createLiveApi } from "./api";
import { LiveChatContext } from "./LiveChatSign";
// SAFETY: React's test flag enables act checks in this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
it("uses the project's existing chat send and preserves unsent words; another project cannot receive it", async () => {
  const sent: { target: string; text: string }[] = [];
  mockIPC((cmd, payload) => {
    if (cmd === "pane_send") {
      // SAFETY: pane_send's IPC boundary carries this target and text.
      sent.push(payload as { target: string; text: string });
      return { outcome: "delivered", error: null };
    }
    if (cmd === "autonomy_get") return JSON.stringify({ resolved: { harness: "prompt", baton: "ask" } });
    return null;
  }, { shouldMockEvents: true });
  const binding: ChatBinding = { project: "alpha", machine: "studio", seat: "orchestrator", pane: "surface-1", sessionId: "first", worktree: "/projects/alpha" };
  function Harness() {
    const root = useRef<HTMLDivElement>(null);
    const input = useChatInput(binding, "chat:1", root);
    return <div ref={root} onFocusCapture={input?.focus}><ComposerAdapter project="alpha" target="chat:1" live liveWhy="" model="codex" modelSource="reported" working={false} userTexts={[]} context={{tokens:null,window:200000,frac:null}} fontStep="m" onFontStep={() => {}} onSent={() => {}} onLongRunChange={() => {}} onDispatch={() => {}} /></div>;
  }
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  try {
    await act(async () => root.render(<Harness />));
    const box = host.querySelector("textarea")!;
    await act(async () => {
      box.focus(); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "My unsent words");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => sendLiveMessage("alpha", "Please stop: Clay model"));
    expect(sent).toEqual([{ target: "chat:1", text: "Please stop: Clay model" }]);
    expect(box.value).toBe("My unsent words");
    await expect(sendLiveMessage("beta", "Looks good")).rejects.toThrow("Open the project's chat");
  } finally { await act(async () => root.unmount()); host.remove(); clearMocks(); draftSlots.reset(); }
});

it("notifies /live/chat-sent with a requestId when typing Looks good in the composer, but never for button sends", async () => {
  const hubCalls: { path: string; body: { project: string; text: string; requestId?: string } }[] = [];
  const api = createLiveApi("http://hub.test", async args => {
    hubCalls.push({ path: args.path, body: JSON.parse(args.body ?? "{}") });
    return { status: 200, body: '{"ok":true,"settled":[]}' };
  });
  mockIPC(cmd => {
    if (cmd === "pane_send") return { outcome: "delivered", error: null };
    if (cmd === "autonomy_get") return JSON.stringify({ resolved: { harness: "prompt", baton: "ask" } });
    return null;
  }, { shouldMockEvents: true });
  const binding: ChatBinding = { project: "alpha", machine: "studio", seat: "orchestrator", pane: "surface-1", sessionId: "first", worktree: "/projects/alpha" };
  function Harness() {
    const root = useRef<HTMLDivElement>(null);
    const input = useChatInput(binding, "chat:1", root);
    return <LiveChatContext.Provider value={{ project: "alpha", api, shown: false, visible: true, open: () => {}, dismiss: () => {} }}>
      <div ref={root} onFocusCapture={input?.focus}><ComposerAdapter project="alpha" target="chat:1" live liveWhy="" model="codex" modelSource="reported" working={true} userTexts={[]} context={{tokens:null,window:200000,frac:null}} fontStep="m" onFontStep={() => {}} onSent={() => {}} onLongRunChange={() => {}} onDispatch={() => {}} /></div>
    </LiveChatContext.Provider>;
  }
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  try {
    await act(async () => root.render(<Harness />));
    // Button message goes out via registerLiveSender without calling /live/chat-sent.
    await act(async () => sendLiveMessage("alpha", "Looks good: Bus stop"));
    expect(hubCalls).toEqual([]);

    // Typing "Looks good: Bus stop" while agent is working notifies /live/chat-sent immediately with a requestId.
    const box = host.querySelector("textarea")!;
    await act(async () => {
      box.focus();
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "Looks good: Bus stop");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(hubCalls).toHaveLength(1);
    expect(hubCalls[0].path).toBe("/live/chat-sent");
    expect(hubCalls[0].body.project).toBe("alpha");
    expect(hubCalls[0].body.text).toBe("Looks good: Bus stop");
    expect(hubCalls[0].body.requestId).toBeTruthy();
  } finally { await act(async () => root.unmount()); host.remove(); clearMocks(); draftSlots.reset(); }
});
