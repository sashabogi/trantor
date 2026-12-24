import { join } from "node:path";
import { handoffDir } from "../../lib/project.mjs";
import { renderStateBlock, capSummary } from "./handoff.mjs";
import { stateTurnLabel, handoffFactsBlock } from "./handoff-facts.mjs";
import { formatSubagentManifest } from "../../lib/subagent-manifest.mjs";
import { runningHelpersBlock } from "./helper-note.mjs";

function sanitize(s) {
  let out = "";
  for (const ch of String(s ?? "")) {
    const c = ch.codePointAt(0);
    const bad = (c < 0x20 && c !== 9 && c !== 10 && c !== 13) || c === 0x7f || c === 0x2028 || c === 0x2029;
    out += bad ? " " : ch;
  }
  return out;
}

// #5645 injection cap — #8222: the writer persists rec.summary UNCAPPED (a JSON record has no
// context budget), so this reader is the ONLY place the ~4KB injection budget is enforced. The cut
// is section-aware (TASK / STATE / OPEN THREADS survive; KEY DECISIONS / KEY FILES elide) and the
// pointer names the full record for whatever was dropped.
const HANDOFF_INJECT_CAP = 4096;
function capHandoffSummary(handoff) {
  let s = String(handoff?.summary || "");
  const marker = s.indexOf("\n---\n## Verbatim recent exchange");
  if (marker > 0) s = s.slice(0, marker);
  if (s.length <= HANDOFF_INJECT_CAP) return s;
  let ptr = `\n\n…(summary capped at ${HANDOFF_INJECT_CAP} chars — full record: ${join(handoffDir(), `${handoff.id}.json`)}`;
  if (handoff.transcript_path) ptr += ` · full transcript: ${handoff.transcript_path}`;
  return capSummary(s, HANDOFF_INJECT_CAP) + ptr;
}

// #15450: the whole handoff block is capped too. The summary cap alone left the state, facts, git
// status and sub-agent manifest unbounded: a 53 KB handoff buried a 915-character orchestrator role.
const HANDOFF_BLOCK_CAP = Number(process.env.TRANTOR_HANDOFF_BLOCK_CAP) || 12000;
function capHandoffBlock(text, handoff) {
  if (text.length <= HANDOFF_BLOCK_CAP) return text;
  const close = `</trantor-handoff>\n`;
  const ptr = `\n…(handoff capped at ${HANDOFF_BLOCK_CAP} of ${text.length} chars — full record: ${join(handoffDir(), `${handoff.id}.json`)}${handoff.transcript_path ? ` · full transcript: ${handoff.transcript_path}` : ""})\n`;
  const room = HANDOFF_BLOCK_CAP - ptr.length - close.length;
  const cut = text.lastIndexOf("\n", room);
  return text.slice(0, cut > 0 ? cut : room) + ptr + close;
}

export function renderHandoffContext(handoff, { claimed = true } = {}) {
  let handoffCtx = "";
  handoffCtx += `<trantor-handoff id="${sanitize(handoff.id)}" from="${sanitize(handoff.machine)}" trigger="${sanitize(handoff.trigger)}" mode="${sanitize(handoff.mode === "unattended" ? "unattended" : "attended")}">\n`;
  // #5645 mandate pinning: the successor's orders ride rec.mode (#5644's long-run switch flips it).
  // attended (default) = recap-then-WAIT; unattended = recap-then-RESUME — the handoff's OPEN
  // THREADS are the work order ("handoffs must never be a break").
  if (handoff.mode === "unattended") {
    handoffCtx += `🔄 **You are taking over from a prior session that hit its context limit, in UNATTENDED (long-run) mode.** This is a fresh full window. Resume the work below — the prior session's summary, git state, and a pointer to its full transcript (searchable) follow. Continue from "OPEN THREADS & NEXT STEPS"; do not restart from scratch.\n\n**READ BEFORE YOU BUILD (#8162).** This summary is a POINTER to the project's context, not a replacement for it. Open every file this handoff names as read-first — its memory notes, current-state file, and any files the handoff names — BEFORE you touch code. Reading is not waiting, and it is not optional: three days running, successors recapped from this summary alone and went straight to code, burning a fifth of a context window rediscovering what was already written down. The ledger now checks which files you opened, not whether you replied.\n\nThen recap the task, state, and next step in at most 3 sentences, then RESUME the open threads — they are your work order. Do NOT wait for the user; keep building. Keep replies short: no status tables, no headers, no walls of text.\n\n`;
  } else {
    handoffCtx += `🔄 **You are taking over from a prior session that hit its context limit.** This is a fresh full window. Resume the work below — the prior session's summary, git state, and a pointer to its full transcript (searchable) follow. Continue from "OPEN THREADS & NEXT STEPS"; do not restart from scratch.\n\n**READ BEFORE YOU ANSWER (#8162).** This summary is a POINTER to the project's context, not a replacement for it. Open every file this handoff names as read-first — its memory notes, current-state file, and any files the handoff names — before you recap. A 3-sentence recap is producible from this summary alone, which is exactly how three days of takeovers went straight to code without opening anything. The ledger now checks which files you opened, not whether you replied.\n\nThen recap the task, state, and next step in at most 3 sentences, then wait. Keep replies short: no status tables, no headers, no walls of text unless the user explicitly asks for detail.\n\n`;
  }
  const transcriptPath = sanitize(handoff.transcript_path || "").replace(/[\r\n]+/g, " ").trim();
  if (transcriptPath) {
    handoffCtx += `Previous transcript: ${transcriptPath} (grep it for detail the summary left out)\n\n`;
  }
  handoffCtx += sanitize(runningHelpersBlock(handoff.projectName || ""));
  // Verification gates FIRST — these are structured "must verify before shipping" claims the prior
  // session couldn't independently prove. They go above the summary on purpose: a safety-critical
  // check must not be skimmed past (the lesson of the lost "verify Gail coefficients" intent).
  if (Array.isArray(handoff.verifyGates) && handoff.verifyGates.length) {
    handoffCtx += `## ⚠️ UNVERIFIED — verify before shipping (${handoff.verifyGates.length})\n`;
    handoffCtx += `The prior session flagged these as NOT independently verified. Do NOT commit or ship the related work until each is verified (or explicitly waived WITH the user) — passing the author's own tests is not verification. Resolve via the \`relay_verify_gate\` tool (action "resolve") once checked.\n`;
    for (const g of handoff.verifyGates) {
      handoffCtx += `- **#${sanitize(String(g.id))}: ${sanitize(g.claim)}**${g.why ? ` — ${sanitize(g.why)}` : ""}`;
      if (g.howToVerify) handoffCtx += `\n    how to verify: ${sanitize(g.howToVerify)}`;
      handoffCtx += `\n`;
    }
    handoffCtx += `\n`;
  }
  // The structured working state (TDD §4.5), AFTER the recap instruction and above the prose: it
  // is bounded by the schema's own caps, so unlike the summary it cannot have lost a member to an
  // elision (#6528). A record without one — every handoff until the flag is on — renders nothing
  // and the successor sees exactly today's prose handoff.
  const stateBlock = renderStateBlock(handoff.state);
  if (stateBlock) {
    handoffCtx += `## Working state (structured, card #${sanitize(String(handoff.state.card || 0))}${stateTurnLabel(handoff.state)})\n`;
    handoffCtx += `${sanitize(stateBlock)}\n\n`;
  }
  handoffCtx += handoffFactsBlock(handoff, claimed, sanitize);
  handoffCtx += `## Handoff summary\n${sanitize(capHandoffSummary(handoff))}\n`;
  if (handoff.gitStatus) handoffCtx += `\n## Git working-tree at handoff\n\`\`\`\n${sanitize(handoff.gitStatus)}\n\`\`\`\n`;
  // Sub-agent manifest: LIVE-primary, snapshot-as-fallback. The prior session may have had
  // sub-agents (Agent/Task, Workflow) building things you can't see in its narrative — and a
  // kill can corrupt an agent's finished file on disk. Direct the successor to re-derive LIVE
  // (reconciles against current disk) and trust that over the baked snapshot.
  if (handoff.subagents && handoff.subagents.counts && handoff.subagents.counts.total) {
    const sa = handoff.subagents;
    handoffCtx += `\n## Sub-agents the prior session ran (${sa.counts.total}: ${sa.counts.completed} completed, ${sa.counts.inFlight} still working at handoff)\n`;
    handoffCtx += `**Before continuing, get the LIVE manifest** — run \`trantor agents ${sanitize(handoff.session_id)}\` (or \`trantor agents\` from this project). It re-derives from CURRENT disk, flagging any file an agent finished that was later clobbered — do NOT assume "nothing survived"; recover from the agent's transcript. Trust the live command over the snapshot below.\n`;
    if (sa.counts.suspectFiles) handoffCtx += `⚠️ ${sa.counts.suspectFiles} file(s) an agent wrote looked CLOBBERED at handoff time — verify with the live command and recover.\n`;
    handoffCtx += `\n\`\`\`\n${sanitize(formatSubagentManifest(sa, { heading: false }))}\n\`\`\`\n`;
  }
  if (transcriptPath) handoffCtx += `\n_Full prior transcript: ${transcriptPath}_\n`;
  handoffCtx += `</trantor-handoff>\n`;
  const capped = capHandoffBlock(handoffCtx, handoff);
  return { text: capped, raw: handoffCtx.length, injected: capped.length };
}
