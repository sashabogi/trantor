// Every relay tool call a seat makes is metered + audited HERE at the hub, keyed by the signing
// seat, so a code-mode script that fires dozens of calls in one exec still lands one row each.
// The burst limiter is generous by default; a runaway code-mode script is the shape it caps.

const LIMIT = Math.max(1, Number(process.env.RELAY_BURST_LIMIT || 120));
const WINDOW_MS = Math.max(1000, Number(process.env.RELAY_BURST_WINDOW_MS || 60000));

// One hub endpoint backs several tools (e.g. /send is relay_send, relay_ask and relay_handoff);
// the map keeps the PRIMARY tool for attribution. Reads that the desktop polls continuously
// (/tasks, /peers, /inbox, /poll) stay OUT so the audit is never swamped by the operator's UI.
const TOOL_BY_ENDPOINT = new Map([
  ["GET /contracts", "relay_contracts"],
  ["POST /task", "relay_task_add"],
  ["POST /task/checklist-toggle", "relay_task_check"],
  ["POST /task/update", "relay_task_move"],
  ["POST /project", "relay_project_brief"],
  ["POST /advise", "relay_advise"],
  ["POST /lesson", "relay_lesson"],
  ["POST /verify-gate", "relay_verify_gate"],
  ["POST /propose", "relay_propose"],
  ["POST /proposal/withdraw", "relay_withdraw_proposal"],
  ["POST /send", "relay_send"],
  ["POST /duty/failure", "relay_duty_failure"],
  ["POST /status", "relay_status"],
  ["POST /handoff", "relay_handoff"],
]);

export function toolFor(method, path) {
  const key = `${method} ${path}`;
  if (TOOL_BY_ENDPOINT.has(key)) return TOOL_BY_ENDPOINT.get(key);
  if (path === "/dispatch" || path.startsWith("/dispatch/")) return "relay_dispatch";
  return null;
}

export function cardOf(path, q, b) {
  if (path === "/task/update" || path === "/task/checklist-toggle" || path === "/card") {
    const n = Number(b?.id ?? q?.id);
    return Number.isInteger(n) && n > 0 ? n : null;
  }
  return null;
}

export function seatOf(auth, q, b) {
  if (auth?.identity?.name) return String(auth.identity.name).slice(0, 120);
  return String(b?.session || b?.by || b?.from || q?.session || "").slice(0, 120);
}

// The operator's desktop (a "human" identity) polls /tasks & /peers on a timer; its traffic is
// not relay-tool use. Off/warn mode carries no identity, so those requests are metered instead.
export function skipHuman(auth) {
  return !!auth?.identity && auth.identity.kind === "human";
}

export function createRelayMeter({ appendEvent, now = Date.now }) {
  const buckets = new Map();
  function prune() {
    const cut = now() - WINDOW_MS;
    for (const [seat, b] of buckets) if (b.start <= cut) buckets.delete(seat);
  }
  function admit(seat) {
    if (!seat) return { ok: true };
    const ts = now();
    let b = buckets.get(seat);
    if (!b || ts - b.start >= WINDOW_MS) { b = { start: ts, count: 0 }; buckets.set(seat, b); }
    if (b.count >= LIMIT) {
      const retry = Math.max(1, Math.ceil((b.start + WINDOW_MS - ts) / 1000));
      return { ok: false, code: 429, retryAfter: retry,
        error: `burst limit exceeded: ${seat} made ${LIMIT} relay calls in ${Math.round(WINDOW_MS / 1000)}s; clears in ${retry}s` };
    }
    b.count += 1;
    if (buckets.size > 2000) prune();
    return { ok: true };
  }
  function record({ seat, tool, card, project, method, path, refused = false }) {
    const extra = { tool, card: card || null, method, path };
    if (refused) extra.refused = true;
    appendEvent("relay.call", project || "", seat || "", extra);
  }
  return { admit, record, LIMIT, WINDOW_MS };
}
