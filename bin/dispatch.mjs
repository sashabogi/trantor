#!/usr/bin/env node
// #14678: trantor dispatch admits planned cards through the hub (POST /dispatch); the hub admits or refuses.
//   --decision <id> [--card <n>]... [--json] · --json < {decisionId,card,cardRevision,expectedPolicyVersion}
//   status <attemptId> [--json] · preflight [--json] [--snapshot <id>] with optional {"cards":[...]} on stdin
import { readFileSync } from "node:fs";
import { signedGet, signedPost, sessionContext } from "../hooks/lib/api.mjs";
import { busDir } from "../lib/project.mjs";
import { loadRegistry } from "../lib/canary/registry.mjs";
import {
  dispatchDecision, idempotencyKey, parseCards, preflight, readCachedAdvice, renderDispatch, requestDispatch,
} from "../lib/dispatcher/preflight.mjs";

const args = process.argv.slice(2);
if (args[0] === 'policy' && args[1] === 'draft') {
  const { runPolicyDraft } = await import('./policy-draft.mjs');
  process.exit(await runPolicyDraft(args.slice(2)));
}
const asJson = args.includes("--json");
const flag = (name) => { const i = args.indexOf(name); return i > -1 ? args[i + 1] : null; };
const flags = (name) => args.flatMap((a, i) => (a === name ? [args[i + 1]] : []));
const { project } = sessionContext();
const BUS = busDir();
const get = (path) => signedGet(path, { project, timeoutMs: 5000 });
const post = (path, body) => signedPost(path, body, { project, timeoutMs: 10000 });
const print = (value, text) => console.log(asJson ? JSON.stringify(value, null, 2) : text);
const stdinJson = () => {
  if (process.stdin.isTTY) return null;
  const raw = readFileSync(0, "utf8").trim();
  return raw ? JSON.parse(raw) : null;
};

async function status(attemptId) {
  const r = await get(`/dispatch/${encodeURIComponent(attemptId)}`);
  if (!r.ok) {
    print({ ok: false, status: r.status, code: r.json?.code || (r.status === 0 ? "hub_unreachable" : `http_${r.status}`) },
      `attempt ${attemptId}: ${r.status === 0 ? `hub unreachable (${r.reason})` : r.json?.code || `HTTP ${r.status}`}`);
    return r.status === 0 ? 3 : 1;
  }
  const a = r.json;
  print(a, `attempt ${a.attemptId}: #${a.card} ${a.state} · generation ${a.generation} · lease ${a.leaseId}${a.failure ? ` · failed ${a.failure.code}` : ""}`);
  return 0;
}

async function runPreflight() {
  const input = stdinJson();
  const cards = await parseCards(input?.cards || []);
  const out = await preflight({ get, busDir: BUS, project, cards, rows: loadRegistry(), snapshotId: flag("--snapshot") });
  print(out, out.lines.join("\n") || "preflight: nothing open");
  return out.ok ? 0 : 1;
}

async function admit() {
  const decisionId = flag("--decision");
  if (decisionId) {
    const cached = readCachedAdvice(BUS, project);
    if (cached?.decision?.id !== decisionId) {
      print({ ok: false, code: "decision_unknown", decisionId },
        `decision ${decisionId} is not the last hub decision for ${project}; run trantor advise --json first`);
      return 1;
    }
    const only = flags("--card").map(Number);
    const outcome = await dispatchDecision({ post, decision: cached.decision, project, only: only.length ? only : null });
    print(outcome, renderDispatch(outcome));
    return outcome.admitted === outcome.results.length && outcome.results.length ? 0 : 3;
  }
  const input = stdinJson();
  if (!input?.decisionId) {
    console.error("usage: trantor dispatch --decision <id> [--card <n>]... [--json] | --json < request | status <attemptId> | preflight");
    return 2;
  }
  const request = { schemaVersion: 1, project, decisionId: input.decisionId, card: input.card, cardRevision: input.cardRevision,
    expectedPolicyVersion: input.expectedPolicyVersion,
    idempotencyKey: input.idempotencyKey || idempotencyKey({ project, decisionId: input.decisionId, card: input.card, cardRevision: input.cardRevision }) };
  const result = await requestDispatch({ post, request });
  const outcome = { decisionId: request.decisionId, admitted: result.admitted ? 1 : 0, results: [result] };
  print(outcome, renderDispatch(outcome));
  return result.admitted ? 0 : 3;
}

const sub = args[0];
const code = sub === "status" ? await status(args[1]) : sub === "preflight" ? await runPreflight() : await admit();
// Let pending stdout writes finish before the CLI exits.
process.exitCode = code;
