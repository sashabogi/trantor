// @vitest-environment happy-dom
// #18959: the chat against a hub of its own, so the rows and stream frames are the hub's, not written by hand here.
import { act, useMemo } from "react";
import { createRoot } from "react-dom/client";
import { spawn } from "node:child_process";
import { get, request } from "node:http";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { emit } from "@tauri-apps/api/event";
import { Transcript } from "../../v2/chat/Transcript";
import { layoutTalk } from "./talkItems";
import type { Turn } from "./streaming";
import { useAgentTalk } from "./useAgentTalk";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
const ME = "studio-mac:trantor", ASHER = "studio-mac:asher";
const TURNS: Turn[] = [{ role: "user", user_authored: true, ts: Date.now() - 60_000, blocks: [{ kind: "text", text: "Go" }] }];

/** The hub runs in a process of its own and goes when this one lets go of it, also after a crash. */
async function startHub() {
  const helper = pathToFileURL(join(import.meta.dirname, "../../../../test/lib/test-hub.mjs")).href;
  const keeper = spawn(process.execPath, ["--input-type=module", "-e", `import { startTestHub } from ${JSON.stringify(helper)};
    const hub = await startTestHub(); console.log(hub.base); process.stdin.on("end", async () => { await hub.stop(); process.exit(0); }).resume();`], { stdio: ["pipe", "pipe", "inherit"] });
  const gone = new Promise<void>(done => keeper.once("exit", () => done()));
  const base = await new Promise<string>((resolve, reject) => { keeper.stdout.once("data", line => resolve(String(line).trim())); void gone.then(() => reject(new Error("The hub did not start."))); });
  return { base, stop: () => { keeper.stdin.end(); return gone; } };
}
/** Over node's own client: the page's fetch may not leave its origin. */
const call = (base: string, method: string, path: string, body?: string | null) => new Promise<{ status: number; body: string }>((resolve, reject) => {
  const sent = request(base + path, { method, headers: { "content-type": "application/json" } }, answer => {
    let text = ""; answer.on("data", part => { text += part; }); answer.on("end", () => resolve({ status: answer.statusCode ?? 0, body: text }));
  });
  sent.on("error", reject); sent.end(body ?? undefined);
});
function Chat() {
  const { me, messages, agents } = useAgentTalk("trantor", true), layout = useMemo(() => layoutTalk(TURNS, messages, true), [messages]);
  return <Transcript turns={TURNS} results={{}} talk={{ layout, project: "trantor", hidden: false, view: { me, agents, start: "folded" } }} />;
}

it("an answer this chat's own session sends lands in the open card and ends \"Waits for\"", async () => {
  const hub = await startHub();
  const host = document.createElement("div"), root = createRoot(host); document.body.append(host);
  const send = async (from: string, to: string, text: string) => {
    const answer = await call(hub.base, "POST", "/send", JSON.stringify({ from, to, text, project: to.split(":")[1] }));
    expect(answer.status).toBe(200); const { id } = JSON.parse(answer.body); return Number(id);
  };
  const waiting = () => host.querySelector("[data-talk-waiting]")?.textContent;
  const shown = () => [...host.querySelectorAll("[data-talk-message]")].map(row => Number(row.getAttribute("data-talk-message")));
  const until = async (ready: () => boolean) => { for (let i = 0; i < 100 && !ready(); i++) await act(async () => { for (const frame of frames.splice(0)) await emit("hub-event", frame); await new Promise(done => setTimeout(done, 20)); }); };
  mockIPC((cmd, args) => {
    if (cmd === "machine_id") return "studio-mac";
    if (cmd === "hub_for_project" || cmd === "project_hub") return hub.base;
    if (cmd !== "hub_request") return null;
    // SAFETY: HubClient sends its method, path and body in every hub_request.
    const { method, path, body } = args as { method: string; path: string; body: string | null };
    return call(hub.base, method, path, body);
  }, { shouldMockEvents: true });
  // The part identity.rs plays in the app: one frame of the hub's stream is one hub-event.
  const frames: string[] = []; let rest = "", open = false;
  const stream = get(`${hub.base}/stream?events=1`, answer => { open = true; answer.setEncoding("utf8"); answer.on("error", () => {}); answer.on("data", (part: string) => {
    const lines = (rest + part).split("\n"); rest = lines.pop() ?? "";
    for (const line of lines) if (line.startsWith("data:")) frames.push(line.slice(5).trim());
  }); });
  stream.on("error", () => {});
  try {
    const asked = await send(ASHER, ME, "Is something else using the machine?");
    await act(async () => root.render(<Chat />)); await until(() => open && !!waiting());
    expect(waiting()).toMatch(/^Waits for trantor since /);
    const more = await send(ASHER, ME, "It is slow here."); await until(() => shown().includes(more));
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Show the messages with asher"]')?.click());
    expect(shown()).toEqual([asked, more]); expect(waiting()).toMatch(/^Waits for trantor since /);
    const answered = await send(ME, ASHER, "No, it is free now."); await until(() => shown().includes(answered));
    expect(host.querySelectorAll("[data-talk-card]")).toHaveLength(1); expect(shown()).toEqual([asked, more, answered]);
    expect(host.querySelector(`[data-talk-message="${answered}"]`)?.textContent).toContain("trantor to asher"); expect(waiting()).toBeUndefined();
  } finally { stream.destroy(); await act(async () => root.unmount()); host.remove(); clearMocks(); await hub.stop(); }
}, 20_000);
