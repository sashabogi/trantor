#!/usr/bin/env node
// A chat answer can leave its Inbox ask open. Remind the model; only it can decide to withdraw.
// Keep synchronous identity and filesystem work inside the worker so the outer deadline holds.
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { readStdinWithin } from "./lib/fail-open.mjs";
import { isPersonPrompt, lastPersonPromptAt } from "./lib/person-prompt.mjs";

if (isMainThread) {
  const finish = value => { process.stdout.write(JSON.stringify(value)); process.exit(0); };
  const timer = setTimeout(() => finish({}), 2000);
  try {
    const input = JSON.parse((await readStdinWithin(100)) || "{}");
    const event = input.hook_event_name;
    if (!input.session_id || input.agent_id || !["UserPromptSubmit", "Stop"].includes(event) ||
        (event === "Stop" && input.stop_hook_active) ||
        (event === "UserPromptSubmit" && !isPersonPrompt(input.prompt))) finish({});
    const worker = new Worker(new URL(import.meta.url), { workerData: { input, typedAt: Date.now() }, stdout: true, stderr: true });
    worker.on("message", result => { clearTimeout(timer); finish(result); });
    worker.on("error", () => finish({}));
    worker.on("exit", () => finish({}));
  } catch { finish({}); }
} else {
  try { parentPort.postMessage(await reminder(workerData)); }
  catch { parentPort.postMessage({}); }
}

async function reminder({ input, typedAt }) {
  const { readFileSync, writeFileSync, mkdirSync, renameSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { createHash } = await import("node:crypto");
  const { homedir } = await import("node:os");
  const { busDir } = await import("../lib/project.mjs");
  const { sessionContext, signedGet } = await import("./lib/api.mjs");
  const { hostHere } = await import("../lib/helper-host.mjs");
  const cwd = input.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd();
  if (hostHere() || (!process.env.RELAY_SESSION && !process.env.RELAY_PROJECT && cwd === homedir())) return {};
  const { session, project } = sessionContext(cwd);
  const key = createHash("sha256").update(JSON.stringify([project, session, input.session_id])).digest("hex");
  const dir = join(busDir(), "answered-asks");
  const path = join(dir, `${key}.json`);
  let saved = { typedAt: 0, seen: [] };
  try { saved = JSON.parse(readFileSync(path, "utf8")); } catch {}
  const seen = new Set(Array.isArray(saved.seen) ? saved.seen : []);
  const save = () => {
    mkdirSync(dir, { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ typedAt: saved.typedAt, seen: [...seen] }), { mode: 0o600 });
    renameSync(tmp, path);
  };
  const prompt = input.hook_event_name === "UserPromptSubmit";
  if (prompt) { saved.typedAt = typedAt; save(); }
  const personAt = prompt ? saved.typedAt : Math.max(lastPersonPromptAt(input.transcript_path) ?? 0, saved.typedAt);
  if (!Number.isFinite(personAt) || personAt <= 0) return {};
  const response = await signedGet(`/person-requests?project=${encodeURIComponent(project)}&type=question&state=open`,
    { session, project, instance: String(input.session_id), timeoutMs: 900 });
  if (!response.ok || !Array.isArray(response.json?.requests)) return {};
  const ids = response.json.requests.filter(row => row.type === "question" && row.state === "open" &&
    row.project === project && row.asker === session && (!row.former?.length || row.former[0] === session) &&
    (row.to === "owner" || /^person:.+/.test(row.to)) && Number.isSafeInteger(row.ref) && row.ref > 0 &&
    (prompt || (Number.isFinite(row.askedAt) && personAt > row.askedAt && !seen.has(row.ref))))
    .map(row => row.ref);
  if (!ids.length) return {};
  const reason = `Open asks ${[...new Set(ids)].map(id => `#${id}`).join(", ")}: answered here in the chat? Withdraw each answered ask with relay_ask(withdraw: <ask id>).`;
  if (prompt) return { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: reason } };
  for (const id of ids) seen.add(id);
  save();
  return { decision: "block", reason };
}
