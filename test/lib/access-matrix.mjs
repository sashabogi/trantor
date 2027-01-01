// Every route of the hub, asked by every kind of signer about every kind of project. The answers in
// test/fixtures/access-answers.json were taken from the hub before it had an access table.
// When a rule changes on purpose: node test/lib/access-matrix.mjs --freeze, and review the lines that moved.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createAuthRuntime } from "../../hub/auth.mjs";

const FILE = fileURLToPath(new URL("../fixtures/access-answers.json", import.meta.url));
export const frozen = () => JSON.parse(readFileSync(FILE, "utf8"));

const GET = ["/project-logo", "/live/settings", "/live", "/live/all", "/live/done", "/live/tidy", "/live/finished", "/live/references", "/live/item", "/live/library", "/live/file", "/", "/ui", "/health", "/_op", "/balances", "/capacity", "/capture/status", "/card", "/catchup", "/claims", "/contracts", "/contracts/transfer",
  "/crew/roster", "/devices", "/dispatch/a1", "/dispatch/a1/top-up", "/dispatcher/account-binding-repairs/r1", "/dispatcher/pacing",
  "/dispatcher/policy", "/dispatcher/rollout", "/economics", "/events", "/focus", "/grants", "/handoffs", "/history", "/holds",
  "/inbox", "/intake", "/keys/usage", "/learning", "/lessons", "/machines/health", "/machines/keeper", "/needs-you", "/notification/resolve", "/orchestrator/lease",
  "/overseer/context", "/overseer/status", "/peer", "/peers", "/people", "/person-requests", "/phases", "/phone/changes", "/phone/changes/diff",
  "/phone/history", "/phone/preview/snapshot", "/phone/preview/targets", "/policy", "/poll", "/project-map", "/projects", "/projects/:project/checks",
  "/projects/:project/git-policy", "/proposals", "/recent", "/requests", "/review", "/session/attachment", "/session/chat",
  "/session/prompt", "/session/prompts", "/session/prompts/status", "/stream", "/tasks", "/telemetry/attempts", "/telemetry/turns",
  "/verify-gates", "/worktree-status", "/rentals", "/rentals/providers"];
const PUT = ["/projects/:project/checks", "/projects/:project/git-policy"];
const POST = ["/live/chat-sent", "/project-logo", "/live/settings", "/live/item", "/live/file", "/live/remove", "/live/seen", "/live/mark", "/live/put-away", "/live/bring-back", "/live/answered", "/live/answer", "/live/tidy", "/live/tidy/undo", "/live/build", "/live/move-file", "/enroll", "/invite", "/advise", "/balances", "/capture/approve", "/capture/ask", "/capture/reply", "/claim",
  "/contracts/transfer", "/crew/command", "/crew/roster", "/delivered", "/device/live-activity/register",
  "/device/live-activity/unregister", "/device/register", "/device/unregister", "/dispatch", "/dispatch/a1/acceptance",
  "/dispatch/a1/events", "/dispatch/a1/heartbeat", "/dispatch/a1/stop", "/dispatch/a1/top-ups/t1/decision", "/dispatch/a1/verify",
  "/dispatcher/account-bindings/b1/repairs", "/dispatcher/bridge-grants", "/dispatcher/cards", "/dispatcher/collectors",
  "/dispatcher/control", "/dispatcher/evidence", "/dispatcher/policy/activate", "/dispatcher/policy/draft",
  "/dispatcher/policy/rollback", "/dispatcher/rollout/baseline", "/dispatcher/rollout/drill", "/dispatcher/rollout/freeze",
  "/dispatcher/rollout/rating", "/dispatcher/rollout/shadow", "/dispatcher/shadow-grants", "/dispatcher/verification-jobs/claim",
  "/dispatcher/verification-jobs/j1/heartbeat", "/dispatcher/verifiers", "/duty/failure", "/focus", "/handoff", "/hold/check",
  "/hold/decide", "/instance/supersede", "/instance/unretire", "/intake", "/intake/announce", "/intake/file", "/lesson",
  "/lesson/update", "/machines/health", "/machines/keeper/drain", "/machines/keeper/mode", "/machines/place", "/machines/place/report", "/needs-you/defer", "/orchestrator/lease", "/orchestrator/switch-progress", "/overseer/duty",
  "/overseer/narrate", "/people", "/person-requests/answer", "/phase", "/phone/changes",
  "/phone/history", "/phone/history/answer", "/phone/history/claim", "/phone/preview/snapshot", "/phone/preview/stop",
  "/phone/preview/target", "/policy", "/project", "/project/delete", "/project/merge", "/project/start",
  "/projects/:project/checks", "/project-map", "/proposal/decide", "/proposal/withdraw", "/propose", "/read", "/register", "/requests/answer",
  "/requests/redirect", "/review/decision", "/review/snapshot", "/send", "/session/answer", "/session/chat", "/session/control",
  "/session/prompt", "/session/prompt/ack", "/session/prompt/cancel", "/session/prompt/claim", "/status", "/subagent-recost",
  "/sweep", "/task", "/task/checklist-toggle", "/task/try-answer", "/task/update", "/telemetry/turns", "/todos", "/unmerged", "/unregister",
  "/usage/claude", "/verify-gate", "/worktree-status", "/rentals/start", "/rentals/sign", "/rentals/end", "/rentals/stop", "/rentals/checked", "/rentals/limit", "/rentals/providers"];
export const ROUTES = [["GET", GET], ["PUT", PUT], ["POST", POST]].flatMap(([method, paths]) => paths.map(path => ({ method, path })));

const PROJECTS = ["home", "linked", "open", "foreign"];
const idOf = project => PROJECTS.indexOf(project) + 1;

function hubState() {
  const rows = extra => PROJECTS.map(project => ({ id: idOf(project), project, ...extra }));
  return {
    aliases: { "home-old": "home" }, projectMeta: {}, identities: {}, instances: {}, dutySession: "duty:desk",
    tasks: rows({ status: "doing" }), proposals: rows({ status: "pending" }), requests: rows({ type: "hold", state: "open" }), sessionPrompts: rows({ status: "queued" }),
    events: rows({ type: "overseer.warn" }),
    peers: Object.fromEntries(PROJECTS.map(project => ["orch:" + project, { project, kind: "orch" }])),
    orgPolicy: { links: [{ projects: ["home", "linked"], reason: "test" }], open: ["open"] },
  };
}

const who = (name, kind, ...scopes) => ({ ok: true, trusted: true, pubkey: name,
  identity: { name, kind, scopes: scopes.map(scope => { const [role, project] = scope.split(" "); return { role, project }; }) } });
const ANSWERERS = {
  "owner of everything": who("sam", "human", "owner *"),
  "owner of home": who("sam", "human", "owner home"),
  "approver of everything": who("phone", "human", "approver *"),
  "approver of home": who("phone", "human", "approver home"),
  "person who writes everywhere": who("kim", "human", "write *"),
  "person who writes home": who("kim", "human", "write home"),
  "person who reads home": who("kim", "human", "read home"),
  "agent that owns everything": who("mac:home", "agent", "owner *"),
  "agent that owns home": who("mac:home", "agent", "owner home"),
  "agent that approves home": who("mac:home", "agent", "approver home"),
  "agent that writes everywhere": who("glm:home", "agent", "write *"),
  "agent that writes home": who("glm:home", "agent", "write home"),
  "agent that writes home and foreign": who("glm:home", "agent", "write home", "write foreign"),
  "agent without a home that writes both": who("roamer", "agent", "write home", "write foreign"),
  "agent that reads everything": who("glm:home", "agent", "read *"),
  "agent that reads home": who("glm:home", "agent", "read home"),
  "duty": who("duty:desk", "agent", "write desk"),
  "agent without scopes": who("glm:home", "agent"),
  "superseded agent": { ...who("glm:home", "agent", "write home"), superseded: true },
  "retired agent": { ...who("glm:home", "agent", "write home"), superseded: true, retired: true },
  "unsigned": { ok: true, trusted: false },
  "failed signature in warn mode": { ok: true, trusted: false, warning: "unsigned" },
};
export const SIGNERS = Object.keys(ANSWERERS);

const named = project => ({ project, id: idOf(project === "home-old" ? "home" : project), session: "orch:" + project });
const ASKED = {
  ...Object.fromEntries(["home", "home-old", ...PROJECTS.slice(1)].map(project => [project, named(project)])),
  "home by id": { id: idOf("home"), session: "orch:home" },
  "foreign by id": { id: idOf("foreign"), session: "orch:foreign" },
  "home named, foreign id": { ...named("foreign"), project: "home" },
  "foreign named, home id": { ...named("home"), project: "foreign" },
  "home, unknown id": { ...named("home"), id: 99 },
  "foreign, unknown id": { ...named("foreign"), id: 99 },
  "nothing": {},
};

function payload(path, asked) {
  if (!asked.session) return {};
  if (path === "/project/merge") return { from: "home", to: asked.project };
  const to = asked.session;
  return { ...asked, eventId: asked.id, from: "glm:home", to, text: "status", scopes: [{ project: asked.project, role: "write" }] };
}

const REFUSED = { "signature required": "S",  "orchestrator instance retired by switch": "R", forbidden: "F" };
const letter = answer => answer.ok ? "." : answer.error.startsWith("cross-project") ? "X" : answer.error.startsWith("only a person can") ? "P" : REFUSED[answer.error] || "?";

function ask(runtime, { method, path }, asked) {
  const fields = payload(path, asked);
  const url = path.replace(":project", encodeURIComponent(asked.project || "home"));
  const [q, b] = method === "GET" ? [Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, String(v)])), {}] : [{}, fields];
  const project = runtime.projectFromRequest(url, q, b, method);
  const signers = Object.values(ANSWERERS);
  // /invite is the one route the hub asks about "*", whatever the request names.
  const enter = signers.map(auth => letter(runtime.authorize(auth, method, url, path === "/invite" ? "*" : project))).join("");
  const cross = method === "POST" ? signers.map(auth => letter(runtime.crossProjectGuard(auth, url, b))).join("") : "";
  return [enter, project, ...(/[^.]/.test(cross) ? [cross] : [])].join("|");
}

/// { mode: { "GET /tasks": { "home": "<a letter per signer>|<project>|<a letter per signer for crossing>" } } }
export function answers() {
  return Object.fromEntries(["enforce", "warn", "off"].map(AUTH_MODE => {
    const runtime = createAuthRuntime({ state: hubState(), markDirty() {}, AUTH_MODE, SUPERSEDE_GRACE_MS: 1000, LOOPBACK_BIND: true, ENROLL_MODE: "tofu" });
    return [AUTH_MODE, Object.fromEntries(ROUTES.map(route => [route.method + " " + route.path,
      Object.fromEntries(Object.entries(ASKED).map(([name, asked]) => [name, ask(runtime, route, asked)]))]))];
  }));
}

if (process.argv.includes("--freeze")) {
  const lines = Object.entries(answers()).map(([mode, routes]) => JSON.stringify(mode) + ": {\n" +
    Object.entries(routes).map(([route, row]) => "  " + JSON.stringify(route) + ": " + JSON.stringify(row)).join(",\n") + "\n}");
  writeFileSync(FILE, "{\n" + lines.join(",\n") + "\n}\n");
}
