// The one answer to "who may call this route". A route without a row does not exist: the hub answers 404.
// needs     public, signed (any enrolled key), or the least role: read, write, approver, owner
// project   where the project comes from (hub/access-projects.mjs); "none" for the whole hub, whatever project it names
// unnamed   who passes when no project comes out: route (the route checks), shared (fleet facts), home (own project); left out: only the role on "*"

// person    what only a person's key may do; duty: the duty seat in every project; crosses: an explicitly linked project (#6228)
// by        "speaker" passes another's named words; "route" refuses any name but the signer's; "stored" keeps the name;
//           everywhere but "speaker" and "route" the hub writes the signer's name over any other
const row = (method, path, needs, project, more) => Object.freeze({ method, path, needs, project, ...more });
const get = (path, needs, project, more) => row("GET", path, needs, project, more);
const put = (path, needs, project, more) => row("PUT", path, needs, project, more);
const post = (path, needs, project, more) => row("POST", path, needs, project, more);

const byRoute = { unnamed: "route" }, shared = { unnamed: "shared" }, speaker = { by: "speaker" }, stored = { by: "stored" };
// These reach a session as the operator's own words (#17873).
const person = { person: "write to a session as the operator" };
// Approving is for people: the operator, or the phone's approver key. Many orchestrator keys own their project
// from old invites, and that must not let them say yes to themselves (#17969).
const approves = { person: "approve or decide this" };
const rules = { person: "set the rules" };
// An agent never answers a question that was put to a person (#17933).
const answers = { person: "answer a question put to a person" };
const recorder = { person: "speak for who recorded a ticket" };

export const ACCESS = Object.freeze([
  get("/live/settings", "read", "none", byRoute),
  post("/live/settings", "owner", "none"),
  get("/live", "read", "declared"),
  get("/live/references", "read", "declared"),
  get("/live/all", "read", "none", byRoute),
  get("/live/done", "read", "none", byRoute),
  get("/live/tidy", "read", "none", byRoute),
  post("/live/tidy", "read", "none", { ...byRoute, person: "tidy up Live" }),
  post("/live/tidy/undo", "read", "none", { ...byRoute, person: "undo a Live tidy up" }),
  get("/live/finished", "read", "none", byRoute),
  post("/live/seen", "approver", "declared", { person: "mark a Live item seen" }),
  get("/live/item", "read", "declared"),
  get("/live/file", "read", "declared"),
  post("/live/item", "write", "declared"),
  post("/live/file", "write", "declared"),
  post("/live/remove", "write", "declared", { person: "remove a Live item" }),
  get("/live/library", "read", "declared"),
  post("/live/mark", "read", "declared"), // the route decides: approved/current a person's key alone, waits/old maker, orchestrator or person
  post("/live/put-away", "read", "declared"), // person or orchestrator; agents only their own unasked items
  post("/live/bring-back", "read", "declared"), // person, orchestrator, or the agent that put it away
  post("/live/answered", "read", "declared"), // person or project orchestrator records an answer from the chat
  post("/live/answer", "read", "declared", { person: "answer a Live item" }), // a person's key stores the composed answer on the item
  post("/live/chat-sent", "read", "declared", person), // person notifies the hub at the moment they send a typed chat line
  post("/live/build", "write", "declared"),
  post("/live/move-file", "write", "declared"), // the route asks the maker/orchestrator/owner for both items
  get("/needs-you", "read", "declared", byRoute),
  post("/needs-you/defer", "read", "none", { ...byRoute, ...approves }),
  get("/", "public", "declared"),
  get("/ui", "public", "declared"),
  row("*", "/health", "public", "declared"),
  post("/enroll", "public", "declared"),
  post("/invite", "owner", "declared", { crosses: "scopes" }),
  get("/_op", "read", "declared", byRoute), // a signer sees the replies to its own writes only

  // presence and messages
  get("/peers", "read", "declared", byRoute),
  get("/peer", "read", "declared", byRoute),
  post("/register", "write", "declared", { crosses: "declared" }),
  post("/unregister", "write", "declared"),
  post("/unmerged", "write", "declared", { crosses: "declared" }), // the route takes a seat's own row, or any from the lead
  post("/status", "write", "session"),
  post("/send", "write", "sender", { duty: true, crosses: "recipient" }),
  post("/delivered", "write", "declared", byRoute),
  post("/read", "write", "declared"),
  get("/inbox", "read", "declared", byRoute),
  get("/poll", "read", "declared", byRoute),
  get("/stream", "read", "declared", byRoute),
  get("/recent", "read", "declared", byRoute),
  get("/contracts", "read", "session"),
  get("/contracts/transfer", "read", "declared"),
  post("/contracts/transfer", "write", "declared"),

  // board
  get("/tasks", "read", "declared", byRoute),
  get("/card", "read", "card", byRoute),
  get("/history", "read", "declared", byRoute),
  get("/events", "read", "declared", byRoute),
  get("/focus", "read", "declared", byRoute),
  post("/focus", "write", "declared"),
  post("/task", "write", "declared", { crosses: "declared", ...stored }),
  post("/task/update", "write", "card or declared", { crosses: "card", ...stored }),
  post("/task/checklist-toggle", "write", "card"),
  post("/task/try-answer", "approver", "card", approves),
  post("/todos", "write", "declared"),
  post("/sweep", "owner", "declared"),
  get("/phases", "read", "declared"),
  post("/phase", "write", "declared", stored),
  get("/verify-gates", "read", "declared", byRoute),
  post("/verify-gate", "write", "declared", stored),
  get("/review", "read", "declared"),
  post("/review/snapshot", "write", "declared", { by: "route" }),
  post("/review/decision", "approver", "declared", { by: "route", ...approves }),
  get("/project-logo", "read", "declared"),
  post("/project-logo", "write", "declared"),
  get("/project-map", "read", "declared"),
  post("/project-map", "write", "declared"),
  get("/worktree-status", "read", "declared"),
  post("/worktree-status", "write", "declared"),

  // projects
  get("/projects", "read", "declared", byRoute),
  get("/catchup", "read", "declared"),
  post("/project", "write", "declared", stored),
  post("/project/start", "write", "declared", byRoute),
  post("/project/delete", "owner", "declared"),
  post("/project/merge", "owner", "merge target", { person: "merge projects" }), // the route asks the same for the project that goes away
  get("/projects/:project/git-policy", "read", "path"),
  put("/projects/:project/git-policy", "owner", "path"),
  get("/projects/:project/checks", "read", "path"),
  put("/projects/:project/checks", "owner", "path"),
  post("/projects/:project/checks", "write", "path"),
  get("/lessons", "read", "declared"),
  post("/lesson", "write", "declared", { unnamed: "home", crosses: "declared", ...stored }),
  post("/lesson/update", "owner", "none", stored),

  // what waits on a person
  get("/person-requests", "read", "declared", byRoute),
  post("/person-requests/answer", "write", "stored request"), // the route asks what the older route of its kind asks

  // rules, claims and what an agent asks to be allowed
  get("/policy", "signed", "none"), // the route shows a signer only its own links
  post("/policy", "owner", "none", rules), // when a hold or a ticket needs a yes
  get("/proposals", "read", "declared", byRoute),
  post("/propose", "write", "declared"),
  post("/proposal/decide", "write", "proposal", approves), // the route asks for an approver
  post("/proposal/withdraw", "write", "proposal"),
  get("/grants", "read", "declared", byRoute),
  get("/claims", "read", "declared", byRoute),
  post("/claim", "write", "declared"),
  get("/holds", "read", "declared", byRoute),
  post("/hold/check", "write", "declared"),
  post("/hold/decide", "write", "declared", { ...byRoute, ...approves }),

  // sessions
  get("/session/chat", "read", "declared"),
  post("/session/chat", "write", "declared"),
  get("/session/prompt", "read", "prompt or declared"),
  // This one makes a row, so an id in the body must not borrow the project of an existing one (#12161).
  post("/session/prompt", "write", "declared", person),
  post("/session/prompt/cancel", "write", "prompt", person),
  post("/session/prompt/claim", "owner", "prompt"),
  post("/session/prompt/ack", "owner", "prompt"),
  get("/session/prompts", "owner", "declared", byRoute),
  get("/session/prompts/status", "read", "declared"),
  get("/session/attachment", "owner", "prompt"),
  post("/session/answer", "write", "declared", person),
  post("/session/control", "approver", "declared", person),
  get("/handoffs", "read", "declared", byRoute),
  post("/handoff", "write", "declared"),
  post("/instance/supersede", "write", "declared", byRoute),
  post("/instance/unretire", "write", "declared", byRoute),
  get("/orchestrator/lease", "read", "declared"),
  post("/orchestrator/lease", "write", "declared"),
  post("/orchestrator/switch-progress", "write", "declared"),

  // the fleet
  get("/crew/roster", "read", "none", shared),
  post("/crew/roster", "write", "none"),
  post("/crew/command", "write", "declared", byRoute),
  get("/machines/health", "read", "declared", shared),
  post("/machines/health", "write", "declared"),
  get("/machines/keeper", "read", "declared", shared),
  post("/machines/place", "write", "declared"),
  post("/machines/place/report", "write", "declared"),
  post("/machines/keeper/drain", "owner", "none"),
  post("/machines/keeper/mode", "owner", "none"),
  get("/capacity", "read", "declared", byRoute),
  // rented machines
  get("/rentals", "read", "declared", byRoute), // without a project: every one the caller may read
  get("/rentals/providers", "read", "none", shared), // balances, like /balances: the same for every project
  post("/rentals/providers", "write", "none", shared),
  post("/rentals/start", "write", "declared"),
  post("/rentals/sign", "write", "declared"),
  post("/rentals/end", "write", "declared"),
  post("/rentals/stop", "write", "declared"), // a wish: the computer with the key ends the machine
  post("/rentals/checked", "write", "declared"), // the route asks for a person: they looked at the service, and it was off
  post("/rentals/limit", "write", "declared"), // the route asks for an owner, or the orchestrator with the operator's yes in the note
  get("/balances", "read", "none", shared),
  post("/balances", "write", "none", { ...shared, ...stored }),
  post("/usage/claude", "write", "none", shared),
  post("/subagent-recost", "write", "none", shared),
  get("/economics", "read", "none", shared),
  get("/learning", "read", "declared", byRoute),
  get("/telemetry/turns", "read", "declared", byRoute),
  post("/telemetry/turns", "write", "declared", byRoute),
  get("/telemetry/attempts", "read", "declared", byRoute),
  get("/keys/usage", "owner", "none"),
  get("/overseer/status", "read", "none", shared),
  get("/overseer/context", "read", "declared"),
  post("/overseer/narrate", "write", "warning"),
  post("/overseer/duty", "owner", "none"),
  post("/duty/failure", "write", "declared", { duty: true }),

  // Capture
  get("/intake", "owner", "none"),
  post("/intake", "owner", "none"),
  post("/intake/announce", "owner", "none"),
  post("/intake/file", "owner", "none"),
  get("/people", "owner", "none"),
  post("/people", "owner", "none", rules), // whose tickets need no yes
  get("/requests", "read", "declared", byRoute),
  post("/requests/answer", "owner", "none", { ...answers, ...speaker }),
  post("/requests/redirect", "owner", "none", { ...approves, ...speaker }),
  get("/capture/status", "read", "declared"),
  post("/capture/approve", "approver", "card", approves),
  post("/capture/ask", "write", "declared", { ...recorder, ...speaker }),
  post("/capture/reply", "write", "declared", { ...answers, ...speaker }),

  // phones
  get("/devices", "signed", "declared"),
  post("/device/register", "signed", "declared"),
  post("/device/unregister", "signed", "declared"),
  post("/device/live-activity/register", "signed", "declared"),
  post("/device/live-activity/unregister", "signed", "declared"),
  get("/notification/resolve", "read", "declared", byRoute),
  post("/phone/history", "approver", "declared"),
  get("/phone/history", "approver", "none", byRoute),
  post("/phone/history/claim", "owner", "none", byRoute),
  post("/phone/history/answer", "owner", "none", byRoute),
  get("/phone/preview/targets", "read", "declared"),
  post("/phone/preview/target", "write", "declared"),
  post("/phone/preview/stop", "write", "declared"),
  get("/phone/preview/snapshot", "read", "declared"),
  post("/phone/preview/snapshot", "write", "declared"),
  get("/phone/changes", "read", "declared"),
  post("/phone/changes", "write", "declared"),
  get("/phone/changes/diff", "read", "declared"),

  // dispatcher: its own store checks the signer's role on every project it touches
  post("/advise", "write", "declared"),
  post("/dispatch", "write", "declared", { crosses: "declared" }),
  get("/dispatch/:id", "read", "declared", byRoute),
  post("/dispatch/:id/heartbeat", "write", "declared", byRoute),
  post("/dispatch/:id/events", "write", "declared", byRoute),
  post("/dispatch/:id/stop", "write", "declared", byRoute),
  post("/dispatch/:id/verify", "write", "declared", byRoute),
  post("/dispatch/:id/acceptance", "write", "declared", byRoute),
  get("/dispatch/:id/top-up", "read", "declared", byRoute),
  post("/dispatch/:id/top-ups/:ask/decision", "write", "declared", byRoute),
  get("/dispatcher/rollout", "read", "declared", byRoute),
  post("/dispatcher/rollout/shadow", "write", "declared", byRoute),
  post("/dispatcher/rollout/rating", "write", "declared", byRoute),
  post("/dispatcher/rollout/freeze", "write", "declared", byRoute),
  post("/dispatcher/rollout/baseline", "write", "declared", byRoute),
  post("/dispatcher/rollout/drill", "write", "declared", byRoute),
  get("/dispatcher/pacing", "read", "declared", byRoute),
  get("/dispatcher/policy", "read", "declared", byRoute),
  post("/dispatcher/policy/activate", "write", "declared", byRoute),
  post("/dispatcher/policy/draft", "write", "declared", byRoute),
  post("/dispatcher/policy/rollback", "write", "declared", byRoute),
  post("/dispatcher/control", "write", "declared", byRoute),
  post("/dispatcher/evidence", "write", "declared", byRoute),
  post("/dispatcher/cards", "write", "declared", byRoute),
  post("/dispatcher/collectors", "write", "declared", byRoute),
  post("/dispatcher/bridge-grants", "write", "declared", byRoute),
  post("/dispatcher/shadow-grants", "write", "declared", byRoute),
  post("/dispatcher/verifiers", "write", "declared", byRoute),
  post("/dispatcher/verification-jobs/claim", "write", "declared", byRoute),
  post("/dispatcher/verification-jobs/:id/heartbeat", "write", "declared", byRoute),
  post("/dispatcher/account-bindings/:id/repairs", "write", "declared", byRoute),
  get("/dispatcher/account-binding-repairs/:id", "read", "declared", byRoute),
]);

const exact = new Map(ACCESS.map(entry => [entry.method + " " + entry.path, entry]));
const patterns = ACCESS.filter(entry => entry.path.includes(":"))
  .map(entry => ({ entry, matches: new RegExp("^" + entry.path.replace(/:\w+/g, "[^/]+") + "$") }));

export function accessTo(method, path) {
  return exact.get(method + " " + path) || exact.get("* " + path)
    || patterns.find(p => p.entry.method === method && p.matches.test(path))?.entry;
}

const RANK = { read: 1, write: 2, approver: 3, owner: 4 };

/// grants: [{ project, role }] with canonical names. An empty project is only covered by "*".
export function grantsAllow(grants, project, role) {
  const need = RANK[role] || RANK.read;
  return grants.some(grant => (RANK[grant.role] || 0) >= need && (grant.project === "*" || (!!project && grant.project === project)));
}

const refuse = (code, error) => ({ ok: false, code, error });

/// signer: { retired, warning, identity, duty, home, grants }. project: what the row's source found, canonical, or "".
export function decide({ mode, method, entry, signer, project }) {
  if (signer.retired && method !== "GET") return refuse(409, "orchestrator instance retired by switch");
  if (!entry) return refuse(404, "not found");
  if (mode === "off" || entry.needs === "public") return { ok: true };
  if (signer.warning && mode === "warn") return { ok: true };
  if (!signer.identity) return refuse(401, "signature required");
  if (entry.person && signer.identity.kind !== "human") return refuse(403, `only a person can ${entry.person}`);
  if (entry.needs === "signed") return { ok: true };
  if (signer.duty && (entry.needs === "read" || entry.duty)) return { ok: true };
  const asked = entry.project === "none" ? "" : project || (entry.unnamed === "home" ? signer.home : "");
  const anywhere = !asked && (entry.unnamed === "route" || entry.unnamed === "shared");
  const allowed = anywhere ? signer.grants.some(grant => grantsAllow([grant], grant.project, entry.needs))
    : grantsAllow(signer.grants, asked, entry.needs);
  return allowed ? { ok: true } : refuse(403, "forbidden");
}
