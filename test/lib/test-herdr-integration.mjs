#!/usr/bin/env node
// The doctor's herdr claude-integration decision, against captured `herdr integration status` output.
import { claudeIntegrationState, probeClaudeIntegration, reportHerdrSessionResume, HERDR_CLAUDE_INSTALL } from "../../lib/herdr-integration.mjs";
import { harness } from "../state/_helpers.mjs";

const { ok, done } = harness();
const wrap = (claude) => `pi: not installed (/h/.pi/x.ts)\n${claude}\ncodex: current (v8) (/h/.codex/x.sh)\n`;

const installed = claudeIntegrationState({ ran: true, stdout: wrap("claude: current (v8) (/h/.claude/hooks/herdr-agent-state.sh)") });
ok("current => installed", installed.state === "installed", JSON.stringify(installed));

const missing = claudeIntegrationState({ ran: true, stdout: wrap("claude: not installed (/h/.claude/hooks/herdr-agent-state.sh)") });
ok("not installed => missing", missing.state === "missing", JSON.stringify(missing));

ok("outdated => outdated", claudeIntegrationState({ ran: true, stdout: wrap("claude: outdated (v6) (/h/x.sh)") }).state === "outdated");
ok("herdr absent => absent", claudeIntegrationState({ ran: false }).state === "absent");
ok("non-zero exit => unknown", claudeIntegrationState({ ran: true, status: 2, stdout: "boom" }).state === "unknown");
ok("garbage => unknown", claudeIntegrationState({ ran: true, stdout: "\u0000\u0001 not a status table" }).state === "unknown");
ok("empty output => unknown", claudeIntegrationState({ ran: true, stdout: "" }).state === "unknown");
ok("no arguments at all => absent, no throw", claudeIntegrationState().state === "absent");
ok("an unrecognised claude status => unknown", claudeIntegrationState({ ran: true, stdout: "claude: ???" }).state === "unknown");
ok("a line for another agent does not count", claudeIntegrationState({ ran: true, stdout: "codex: current (v8) (/x)" }).state === "unknown");

ok("probe: ENOENT => absent", probeClaudeIntegration(() => ({ error: Object.assign(new Error("x"), { code: "ENOENT" }) })).state === "absent");
ok("probe: timeout => unknown", probeClaudeIntegration(() => ({ error: new Error("ETIMEDOUT"), status: null })).state === "unknown");
ok("probe: reads stdout", probeClaudeIntegration(() => ({ status: 0, stdout: "claude: current (v8) (/x)\n" })).state === "installed");
ok("the install command is the documented one", HERDR_CLAUDE_INSTALL === "herdr integration install claude");

let sent = null, wire = "";
const resumeArgv = ["env", "-u", "CLAUDECODE", "TRANTOR_ORCH=trantor", "claude", "--permission-mode", "default", "--resume", "live"];
const previousNs = (BigInt(Date.now()) - 1000n) * 1_000_000n;
const delivered = await reportHerdrSessionResume({ pane: "w1:p1", sessionId: "live", transcriptPath: "/tmp/live.jsonl", resumeArgv }, async (request, bytes) => {
  sent = request;
  wire = bytes;
  return true;
}, async () => "live");
ok("the resume report uses the injected transport and verifies the new binding", delivered === true && sent?.method === "pane.report_agent_session");
ok("the request mirrors herdr's Claude hook with resume source", sent?.params?.source === "herdr:claude"
  && sent?.params?.agent === "claude" && sent?.params?.pane_id === "w1:p1"
  && sent?.params?.agent_session_id === "live" && sent?.params?.agent_session_path === "/tmp/live.jsonl"
  && sent?.params?.session_start_source === "resume");
ok("seq is exact ns-scale and above a previous ns report", sent.params.seq === BigInt(sent.params.seq) && sent.params.seq > previousNs);
ok("the wire carries seq as a bare, unrounded integer", wire.includes(`"seq":${sent.params.seq},`) && !wire.includes(`"seq":"${sent.params.seq}"`));
ok("the request carries the exact resume argv", JSON.stringify(sent?.params?.resume_argv) === JSON.stringify(resumeArgv));

let next = null;
await reportHerdrSessionResume({ pane: "w1:p1", sessionId: "live", resumeArgv }, async request => { next = request; return true; }, async () => "live");
ok("seq stays monotonic within the process", next.params.seq > sent.params.seq);
const stale = await reportHerdrSessionResume({ pane: "w1:p1", sessionId: "live", resumeArgv }, async () => true, async () => "stale");
ok("an ok response with a stale agent_session is not success", stale === false);

done();
