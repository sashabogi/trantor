#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { drillEnv } from "../drill-env.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, "");
const bus = mkdtempSync(join(tmpdir(), "trantor-ask-sidecar-"));
const cwd = mkdtempSync(join(tmpdir(), "trantor-ask-project-"));
const sid = "8ccf328e-ecf9-4322-903d-ca44546e6212";
const sidecar = join(bus, "asks", `${sid}.json`);
let pass = 0, fail = 0;
const ok = (condition, name) => {
  condition ? pass++ : fail++;
  console.log(`  ${condition ? "✓" : "✗"} ${name}`);
};

function run(payload) {
  return spawnSync("node", [join(ROOT, "hooks/ask-sidecar.mjs")], {
    input: JSON.stringify(payload),
    env: { ...drillEnv(), AGENT_BUS_DIR: bus, RELAY_PROJECT: "trantor", HOME: bus },
    encoding: "utf8",
    timeout: 10_000,
  });
}

const questions = [{
  question: "Which release lane?",
  header: "Lane",
  multiSelect: false,
  options: [
    { label: "Stable", description: "Use the tested lane" },
    { label: "Canary", description: "Use the preview lane" },
  ],
}];
const open = {
  hook_event_name: "PreToolUse",
  session_id: sid,
  transcript_path: join(cwd, `${sid}.jsonl`),
  cwd,
  permission_mode: "default",
  tool_name: "AskUserQuestion",
  tool_input: { questions },
  tool_use_id: "toolu_01JASK",
};

console.log("# trantor AskUserQuestion sidecar tests");

const opened = run(open);
const created = JSON.parse(readFileSync(sidecar, "utf8"));
ok(opened.status === 0 && opened.stdout === "{}", "real-shaped PreToolUse returns no decision");
ok(created.session_id === sid && created.project === "trantor" && created.cwd === cwd,
   "open sidecar records session, project, and cwd");
ok(created.tool_use_id === open.tool_use_id && JSON.stringify(created.questions) === JSON.stringify(questions),
   "open sidecar preserves tool id and questions");
ok(Number.isFinite(created.ts), "open sidecar carries an epoch timestamp");
ok(created.event === "PreToolUse" && created.visible_ts === null,
   "PreToolUse records an ask that is not visible yet");

run({ ...open, hook_event_name: "PostToolUse", tool_use_id: "toolu_OTHER" });
ok(existsSync(sidecar), "a stale close cannot erase a newer identified ask");
run({ ...open, hook_event_name: "PostToolUseFailure" });
ok(!existsSync(sidecar), "a matching failure close deletes the sidecar");

const permission = { ...open, hook_event_name: "PermissionRequest" };
delete permission.tool_use_id;
const requested = run(permission);
const withoutId = JSON.parse(readFileSync(sidecar, "utf8"));
ok(requested.status === 0 && requested.stdout === "{}" && withoutId.tool_use_id === null,
   "PermissionRequest may open with a null tool id and returns no decision");
run({ ...open, hook_event_name: "PostToolUse", tool_use_id: "toolu_DIFFERENT" });
ok(!existsSync(sidecar), "any close clears a stored null id because one ask can be live");

run(open);
run(permission);
const afterPermission = JSON.parse(readFileSync(sidecar, "utf8"));
ok(afterPermission.tool_use_id === open.tool_use_id,
   "PermissionRequest preserves the non-null id written by PreToolUse");
ok(afterPermission.event === "PermissionRequest" && Number.isFinite(afterPermission.visible_ts),
   "PermissionRequest marks the existing ask visible without re-keying it");
const visibleContent = readFileSync(sidecar, "utf8");
const visibleMtime = statSync(sidecar).mtimeMs;
run(permission);
ok(readFileSync(sidecar, "utf8") === visibleContent && statSync(sidecar).mtimeMs === visibleMtime,
   "an identical repeated PermissionRequest does not rewrite the sidecar");

run(open);
run({ hook_event_name: "Stop", session_id: sid, cwd });
ok(!existsSync(sidecar), "Stop clears an ask when Claude omits its closing tool hook");

// #7776: the sidecar declares the ask as structure the chips render verbatim.
run(open);
const declared = JSON.parse(readFileSync(sidecar, "utf8"));
ok(declared.kind === "AskUserQuestion" && declared.ask?.question === "Which release lane?",
   "the sidecar declares the first question as `ask`");
ok(JSON.stringify(declared.ask?.options) === JSON.stringify([
     { label: "Stable", description: "Use the tested lane" },
     { label: "Canary", description: "Use the preview lane" },
   ]) && declared.ask?.multi === false,
   "`ask.options` carries every offered option with its description, and `multi` mirrors multiSelect");
run({ ...open, tool_input: { questions: [{ ...questions[0], multiSelect: true, options: [{ label: "Only" }] }] } });
const multi = JSON.parse(readFileSync(sidecar, "utf8"));
ok(multi.ask?.multi === true && JSON.stringify(multi.ask?.options) === JSON.stringify([{ label: "Only" }]),
   "a multi-select ask declares multi, and an option without a description carries none");
run({ ...open, hook_event_name: "PostToolUse" });

const relayAsk = {
  hook_event_name: "PreToolUse",
  session_id: sid,
  cwd,
  tool_name: "mcp__plugin_trantor_relay__relay_ask",
  tool_input: { card: 7776, question: "Which sha is the base?" },
  tool_use_id: "toolu_RELAY",
};
const relayed = run(relayAsk);
const relayStored = JSON.parse(readFileSync(sidecar, "utf8"));
ok(relayed.status === 0 && relayed.stdout === "{}" && relayStored.kind === "relay_ask",
   "a relay_ask PreToolUse opens an ask-shaped sidecar and returns no decision");
ok(relayStored.ask?.question === "Which sha is the base?" && relayStored.ask?.options.length === 0 &&
   relayStored.questions[0]?.question === "Which sha is the base?" && Number.isFinite(relayStored.visible_ts),
   "the relay_ask declares its question with no options, visible at once");
run({ hook_event_name: "Stop", session_id: sid, cwd });
ok(existsSync(sidecar), "Stop keeps a relay_ask open: the turn ended by asking");
run({ hook_event_name: "UserPromptSubmit", session_id: sid, cwd, prompt: "af6f339" });
ok(!existsSync(sidecar), "the next prompt closes a relay_ask");
run({ ...relayAsk, tool_input: { card: 7776 } });
ok(!existsSync(sidecar), "a relay_ask without a question opens nothing");

// #15141: permission dialogs and MCP elicitations ride the same sidecar. The payloads are the
// synthetic copies of what Claude Code 2.1.331 sent a capture hook.
const captured = JSON.parse(readFileSync(join(ROOT, "test/fixtures/blocked-prompts/claude-code-2.1.331.json"), "utf8"));
const shot = name => ({ ...captured[name], session_id: sid, cwd });
const silent = result => result.status === 0 && result.stdout === "" && result.stderr === "";
const stored = () => JSON.parse(readFileSync(sidecar, "utf8"));
const labels = record => record.ask.options.map(option => option.label).join("|");

// The AskUserQuestion file, key for key and byte for byte, with only its clock values masked.
run(open);
run(permission);
const askBytes = readFileSync(sidecar, "utf8").replace(/"(visible_ts|ts)":\d+/g, '"$1":0');
ok(askBytes === JSON.stringify({
     session_id: sid, project: "trantor", cwd, tool_use_id: open.tool_use_id, kind: "AskUserQuestion",
     ask: { question: "Which release lane?", options: questions[0].options, multi: false },
     questions, event: "PermissionRequest", visible_ts: 0, ts: 0,
   }), "the AskUserQuestion sidecar is byte-for-byte what it was before the new kinds");
const askClose = run({ ...open, hook_event_name: "PostToolUse" });
ok(askClose.stdout === "{}" && !existsSync(sidecar), "the AskUserQuestion close still answers {} and deletes its file");

const bashAsked = run(shot("permission_request_bash"));
const bashPrompt = stored();
ok(silent(bashAsked), "a Bash PermissionRequest prints nothing and exits 0");
ok(bashPrompt.kind === "permission" && bashPrompt.detail.tool === "Bash" &&
   bashPrompt.detail.summary === "touch scratch-marker.txt" && bashPrompt.ask.question === "Allow Bash?",
   "the permission sidecar names the tool and carries the command text");
ok(labels(bashPrompt) === "Allow once|Deny" && bashPrompt.ask.multi === false,
   "a permission offers exactly Allow once and Deny");
ok(bashPrompt.questions.length === 0,
   "a prompt sidecar has no questions, so a reader that types picker keys refuses it");
ok(/^prompt_[0-9a-f]{24}$/.test(bashPrompt.tool_use_id) && bashPrompt.event === "PermissionRequest" &&
   Number.isFinite(bashPrompt.visible_ts) && bashPrompt.session_id === sid && bashPrompt.project === "trantor",
   "a payload without a tool id gets a minted one, and the prompt is visible at once");
const bashDone = run(shot("post_tool_use_bash"));
ok(silent(bashDone) && !existsSync(sidecar), "the tool's PostToolUse closes the permission and prints nothing");

run(shot("permission_request_bash"));
run(shot("post_tool_use_mcp"));
run({ ...shot("post_tool_use_bash"), tool_input: { command: "grep -rn total src" } });
run({ ...shot("post_tool_use_bash"), hook_event_name: "PostToolUseFailure", tool_input: { command: "false" } });
ok(existsSync(sidecar) && stored().detail.summary === "touch scratch-marker.txt",
   "another tool that finishes beside it, also of the same kind, leaves an open permission alone");
run(shot("post_tool_use_bash"));
ok(!existsSync(sidecar), "its own tool closes it");

run(shot("permission_request_mcp"));
ok(stored().detail.tool === "mcp__scratch__confirm" && stored().detail.summary === "",
   "a tool call with no input has an empty summary rather than an invented one");
const failed = run({ ...shot("post_tool_use_mcp"), hook_event_name: "PostToolUseFailure" });
ok(silent(failed) && !existsSync(sidecar), "PostToolUseFailure closes the permission and prints nothing");
run({ ...shot("permission_request_bash"), tool_input: { file_path: "/srv/example/notes.md", content: "x" } });
ok(stored().detail.summary === "/srv/example/notes.md", "a file tool is summarised by its path");
run({ ...shot("permission_request_bash"), tool_input: { command: "y".repeat(5000) } });
ok(stored().detail.summary.length === 2000, "a long command is cut to the hub's text limit");
const turnEnd = run({ hook_event_name: "Stop", session_id: sid, cwd });
ok(turnEnd.stdout === "{}" && !existsSync(sidecar), "Stop clears a permission the terminal denied");
run(shot("permission_request_bash"));
run({ hook_event_name: "UserPromptSubmit", session_id: sid, cwd, prompt: "do something else" });
ok(!existsSync(sidecar), "the next prompt clears a permission that Escape interrupted");

const confirmAsked = run(shot("elicitation_confirm"));
const confirm = stored();
ok(silent(confirmAsked), "an Elicitation prints nothing and exits 0");
ok(confirm.kind === "elicitation" && labels(confirm) === "Accept|Decline" && confirm.detail.fields === 0 &&
   confirm.detail.server === "scratch" && confirm.detail.mode === "form" &&
   confirm.ask.question === captured.elicitation_confirm.message && confirm.detail.message === confirm.ask.question,
   "an elicitation with no form fields offers Accept and Decline and carries the server's message");
ok(/^prompt_[0-9a-f]{24}$/.test(confirm.tool_use_id) && confirm.questions.length === 0,
   "a form elicitation has no id of its own, so one is minted");
const accepted = run(shot("elicitation_result_accept"));
ok(silent(accepted) && !existsSync(sidecar), "ElicitationResult closes the elicitation and prints nothing");

run(shot("elicitation_form"));
ok(labels(stored()) === "Decline" && stored().detail.fields === 2,
   "an elicitation with form fields offers Decline only and counts its fields");
ok(silent(run(shot("elicitation_result_cancel"))) && !existsSync(sidecar), "a cancelled elicitation closes too");
// #15735: one string enum field is a pick list; the drill-elicit schema, as the hook receives it.
const enumForm = (properties) => ({ ...shot("elicitation_form"), message: "Elicitation drill (#15474): pick one",
  requested_schema: { type: "object", properties, required: Object.keys(properties) } });
const choiceField = { type: "string", enum: ["Continue", "Stop"], description: "Continue or stop the drill" };
ok(silent(run(enumForm({ choice: choiceField }))), "an enum form elicitation prints nothing");
ok(labels(stored()) === "Continue|Stop|Decline" && stored().detail.field === "choice" &&
   JSON.stringify(stored().detail.values) === '["Continue","Stop"]' && stored().detail.fields === 1,
   "a form whose one field is a string enum offers each value plus Decline and names the field and values");
for (const [why, properties] of [
  ["a boolean field", { loud: { type: "boolean" } }],
  ["free text", { nickname: { type: "string" } }],
  ["two enum fields", { choice: choiceField, other: choiceField }],
  ["an empty enum", { choice: { type: "string", enum: [] } }],
  ["a non-string value", { choice: { type: "string", enum: ["a", 2] } }],
  ["a blank value", { choice: { type: "string", enum: ["a", " "] } }],
  ["a repeated value", { choice: { type: "string", enum: ["a", "a"] } }],
  ["more than twelve values", { choice: { type: "string", enum: Array.from({ length: 13 }, (_, i) => `v${i}`) } }],
]) {
  run(enumForm(properties));
  ok(labels(stored()) === "Decline" && stored().detail.values === undefined, `${why} stays Decline-only`);
}
run({ ...shot("elicitation_url"), requested_schema: { type: "object", properties: { choice: choiceField } } });
ok(labels(stored()) === "Decline", "a URL elicitation never becomes a pick list");
run(shot("elicitation_result_cancel"));
run(shot("elicitation_url"));
ok(labels(stored()) === "Decline" && stored().tool_use_id === "elicit-scratch-1" &&
   stored().detail.mode === "url" && stored().detail.url === "https://example.com/scratch-sign-in",
   "a URL elicitation offers Decline only, keeps the server's elicitation id and shows the link");
run(shot("post_tool_use_bash"));
ok(existsSync(sidecar), "a tool of another server leaves an open elicitation alone");
ok(silent(run(shot("post_tool_use_mcp"))) && !existsSync(sidecar),
   "the MCP tool's PostToolUse closes an elicitation a hook answered, where no result event fires");
run({ ...shot("elicitation_confirm"), message: "" });
ok(stored().ask.question === "scratch requests your input", "an elicitation with no message still says who is asking");
run(shot("elicitation_result_accept"));

run(open);
const beforeOther = readFileSync(sidecar, "utf8");
const otherTool = run(shot("post_tool_use_bash"));
ok(silent(otherTool) && readFileSync(sidecar, "utf8") === beforeOther,
   "another tool finishing leaves an open AskUserQuestion untouched");
run({ ...open, hook_event_name: "PostToolUse" });
run(relayAsk);
run({ ...shot("post_tool_use_bash"), tool_name: relayAsk.tool_name, tool_use_id: relayAsk.tool_use_id });
ok(stored().kind === "relay_ask", "the relay_ask call returning does not close its turn-ending ask");
const gated = run({ ...shot("permission_request_mcp"), tool_name: relayAsk.tool_name, tool_input: relayAsk.tool_input });
ok(silent(gated) && stored().kind === "permission" && stored().resume?.kind === "relay_ask",
   "a relay_ask that needs permission shows the permission and remembers the ask");
run({ ...shot("post_tool_use_bash"), tool_name: relayAsk.tool_name, tool_use_id: relayAsk.tool_use_id });
ok(stored().kind === "relay_ask" && stored().ask.question === "Which sha is the base?" && stored().resume === undefined,
   "once the permitted relay_ask has run, its ask is open again");
run({ hook_event_name: "UserPromptSubmit", session_id: sid, cwd, prompt: "af6f339" });

const noSession = run({ ...shot("permission_request_bash"), session_id: "../escape" });
ok(silent(noSession) && !existsSync(sidecar), "a PermissionRequest with an unusable session id writes nothing and prints nothing");
const noTool = run({ ...shot("permission_request_bash"), tool_name: "" });
ok(silent(noTool) && !existsSync(sidecar), "a PermissionRequest that names no tool writes nothing and prints nothing");
ok(silent(run(shot("elicitation_result_accept"))) && silent(run(shot("post_tool_use_bash"))),
   "a close with nothing open prints nothing");
writeFileSync(sidecar, "not json");
ok(silent(run(shot("post_tool_use_bash"))) && readFileSync(sidecar, "utf8") === "not json",
   "a prompt close leaves an unreadable sidecar alone and prints nothing");
ok(silent(run(shot("permission_request_bash"))) && stored().kind === "permission",
   "a new permission replaces an unreadable sidecar");
run(shot("post_tool_use_bash"));

const everyNewPath = ["permission_request_bash", "permission_request_mcp", "post_tool_use_bash", "post_tool_use_mcp",
  "elicitation_confirm", "elicitation_form", "elicitation_url", "elicitation_result_accept",
  "elicitation_result_cancel", "elicitation_result_url_cancel"].map(name => run(shot(name)));
ok(everyNewPath.every(silent),
   "every captured permission and elicitation payload leaves stdout empty: nothing a reader could take for a decision");
run({ hook_event_name: "Stop", session_id: sid, cwd });

mkdirSync(dirname(sidecar), { recursive: true });
writeFileSync(sidecar, "not json");
const malformedClose = run({ ...open, hook_event_name: "PostToolUse" });
ok(malformedClose.status === 0 && malformedClose.stdout === "{}" && existsSync(sidecar),
   "malformed stored state fails open without returning a decision");

const badInput = spawnSync("node", [join(ROOT, "hooks/ask-sidecar.mjs")], {
  input: "not json",
  env: { ...drillEnv(), AGENT_BUS_DIR: bus, HOME: bus },
  encoding: "utf8",
});
ok(badInput.status === 0 && badInput.stdout === "{}", "malformed stdin fails open");

const hooks = JSON.parse(readFileSync(join(ROOT, "hooks/hooks.json"), "utf8")).hooks;
const commands = event => (hooks[event] ?? []).flatMap(group => group.hooks.map(h => `${group.matcher}:${h.command}`));
for (const event of ["PreToolUse", "PermissionRequest", "PostToolUse", "PostToolUseFailure"]) {
  ok(commands(event).includes(`AskUserQuestion:node \${CLAUDE_PLUGIN_ROOT}/hooks/ask-sidecar.mjs`),
     `${event} registers the AskUserQuestion sidecar hook`);
}
ok(commands("Stop").includes(`:node \${CLAUDE_PLUGIN_ROOT}/hooks/ask-sidecar.mjs`),
   "Stop registers unconditional stale-open cleanup");
ok(commands("PreToolUse").includes(`mcp__.*relay_ask:node \${CLAUDE_PLUGIN_ROOT}/hooks/ask-sidecar.mjs`),
   "PreToolUse registers the relay_ask sidecar hook (#7776)");
ok(commands("UserPromptSubmit").includes(`:node \${CLAUDE_PLUGIN_ROOT}/hooks/ask-sidecar.mjs`),
   "UserPromptSubmit registers the relay_ask close (#7776)");

for (const event of ["PermissionRequest", "PostToolUse", "PostToolUseFailure", "Elicitation", "ElicitationResult"]) {
  ok(commands(event).includes(`:node \${CLAUDE_PLUGIN_ROOT}/hooks/ask-sidecar.mjs`),
     `${event} registers the blocked-prompt sidecar hook for every tool (#15141)`);
}
ok(Object.values(captured).every(value => !/\/Users\/|sashab/i.test(JSON.stringify(value))),
   "the captured fixtures carry no real path or name");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
