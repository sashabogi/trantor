import { measureSync } from "../lib/hub-diagnostics.mjs";
import { createNeedsYouBadges } from "./needs-you-badges.mjs";
import http2 from "node:http2";
import { notificationReference } from "./routes/notifications.mjs";
import { createPrivateKey, sign } from "node:crypto";
import { readFileSync } from "node:fs";

const APNS_HOSTS = {
  sandbox: "api.sandbox.push.apple.com",
  production: "api.push.apple.com",
};
const JWT_REUSE_MS = 50 * 60 * 1000;
const text = (value, max = 300) => String(value || "").slice(0, max);

// #12137: ask alerts are keyed by a tool id string, but the APNs payload's id field is numeric —
// a stable FNV-1a hash bridges the two, and the toolId string rides along so the phone can match.
export function hashId(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h >>> 0;
}

function apnsTransport({ host, path, headers, body }) {
  return new Promise((resolve, reject) => {
    const session = http2.connect(`https://${host}`);
    let settled = false;
    const fail = error => {
      if (settled) return;
      settled = true;
      session.destroy();
      reject(error);
    };
    session.on("error", fail);
    const req = session.request({ ...headers, ":method": "POST", ":path": path });
    let status = 0;
    let responseBody = "";
    req.setEncoding("utf8");
    req.on("response", headers => { status = Number(headers[":status"] || 0); });
    req.on("data", chunk => { responseBody += chunk; });
    req.on("error", fail);
    req.setTimeout(10000, () => fail(new Error("APNs request timed out")));
    req.on("end", () => {
      if (settled) return;
      settled = true;
      session.close();
      resolve({ status, body: responseBody });
    });
    req.end(body);
  });
}

function clearFor(event) {
  // Whatever ends the item clears the phone's alert: decided, resolved, expired or withdrawn.
  if (event.type === "ask.answered" && event.toolId) {
    const toolId = text(event.toolId, 200);
    return { kind: "ask", id: hashId(toolId), toolId, collapse: `ask-${toolId}`, project: text(event.project, 80), silent: true };
  }
  const match = /^(hold|verify\.gate|proposal)\.(?:decided|resolved|closed|expired|withdrawn)$/.exec(event.type || "");
  if (!match) return null;
  const kind = match[1] === "verify.gate" ? "gate" : match[1];
  const id = Number(kind === "hold" ? event.holdId : kind === "gate" ? event.gateId : event.proposalId);
  if (!id) return null;
  return { kind, id, project: text(event.project, 80), silent: true };
}

function captureBody(event, detail) {
  const names = event.recorders;
  if (!names?.length) return detail;
  const who = names.length === 1 ? text(names[0], 120) : `${text(names[0], 120)} and ${names.length - 1} more`;
  const via = event.machine ? ` via ${text(event.machine, 64)}` : "";
  const what = event.tickets?.length > 1 ? `${event.tickets.length} tickets` : "a ticket";
  return `${who} recorded ${what}${via}. ${detail}`;
}

function alertFor(event, state) {
  if (event.captureNotice) return null;
  const base = { project: text(event.project, 80), silent: false, direct: false, category: "" };
  // Use event IDs for hand-offs (one event can file several cards). Resolve the
  // opaque device reference after authentication instead of pushing ticket text.
  if (event.type === "capture.session_needed" || event.type === "capture.session_started") {
    return { ...base, kind: event.type, id: event.id, ownerOnly: true,
      title: event.type === "capture.session_started" ? "Project started" : "Project did not start", body: event.text };
  }
  if (event.type === "handoff.stranded" && Number(event.id)) {
    return { ...base, kind: event.type, id: Number(event.id), ownerOnly: true,
      title: "Orchestrator did not restart", body: event.text };
  }
  if (event.type === "intake.pending" && Number(event.id)) {
    return { ...base, kind: event.type, id: Number(event.id), category: "INTAKE_PENDING",
      title: "New ticket from Trantor Tickets", body: captureBody(event, "No project attached. Start a new project?") };
  }
  if (event.type === "intake.filed" && Number(event.id)) {
    return { ...base, kind: event.type, id: Number(event.id), category: "INTAKE_FILED",
      body: captureBody(event, base.project), title: event.started ? "Project started" : "Tickets filed" };
  }
  if (Number(event.taskId) && ["capture.new", "capture.picked_up", "capture.done", "capture.stuck"].includes(event.type)) {
    const id = Number(event.taskId);
    const ticket = base.project + " #" + id;
    const alert = { ...base, kind: event.type, id };
    if (event.type === "capture.new") return { ...alert, title: "New ticket", body: ticket };
    if (event.type === "capture.picked_up") return { ...alert, title: "Ticket picked up",
      body: ticket + " · " + text(event.seat, 120) + " on " + text(event.machine, 64) };
    if (event.type === "capture.done") return { ...alert, title: "Ticket done", body: ticket };
    const reason = event.reason === "failed" ? "Failed" : event.reason === "blocked" ? "Blocked" : "No progress";
    return { ...alert, title: "Ticket stuck", body: ticket + " · " + reason + ". Open the card for details." };
  }
  if (event.type === "capture.approved" && Number(event.taskId)) {
    return { ...base, kind: event.type, id: Number(event.taskId), category: "CAPTURE_APPROVED",
      body: captureBody(event, base.project), title: "Ticket approved" };
  }
  if (event.type === "hold.opened" && Number(event.holdId)) {
    return { ...base, kind: "hold", id: Number(event.holdId), category: "HOLD",
      title: "File hold" };
  }
  if (event.type === "verify.gate.opened" && Number(event.gateId)) {
    return { ...base, kind: "gate", id: Number(event.gateId), category: "GATE",
      title: "Verify gate" };
  }
  if (event.type === "proposal.filed" && Number(event.proposalId)) {
    return { ...base, kind: "proposal", id: Number(event.proposalId), category: "PROPOSAL",
      title: "Proposal" };
  }
  if (event.type === "ask.opened" && event.toolId) {
    const toolId = text(event.toolId, 200);
    return { ...base, kind: "ask", id: hashId(toolId), toolId, collapse: `ask-${toolId}`,
      title: "Question" };
  }
  if (event.type === "message" && Number(event.msgId)) {
    return { ...base, kind: "message", id: Number(event.msgId), direct: true,
      title: "Message" };
  }
  if (event.type === "presence.offline" && state.peers?.[event.by]?.kind === "agent" && Number(event.id)) {
    return { ...base, kind: "presence", id: Number(event.id),
      title: "Seat offline" };
  }
  return null;
}

export function createNotifier({ diagnostics, state, markDirty, canRead, transport = apnsTransport,
  badgeCount = null, timers = {}, env = process.env, now = Date.now, log = line => process.stderr.write(`[trantor] ${line}\n`) }) {
  const keyId = String(env.APNS_KEY_ID || "");
  const teamId = String(env.APNS_TEAM_ID || "");
  let keyText = String(env.APNS_PRIVATE_KEY || env.APNS_KEY || "").replace(/\\n/g, "\n");
  if (!keyText && env.APNS_KEY_PATH) {
    try { keyText = readFileSync(String(env.APNS_KEY_PATH), "utf8"); }
    catch { log("push disabled: APNS_KEY_PATH unreadable"); }
  }
  const defaultBundleId = String(env.APNS_BUNDLE_ID || "ai.trantor.companion");
  let privateKey = null;
  if (keyId && teamId && keyText) {
    try { privateKey = createPrivateKey(keyText); }
    catch { log("push disabled: invalid APNs key"); }
  } else {
    log("push disabled: no APNs key");
  }
  let cachedJwt = "";
  let cachedJwtAt = 0;
  let activityObserver = null;

  function jwt() {
    const time = now();
    if (cachedJwt && time >= cachedJwtAt && time - cachedJwtAt < JWT_REUSE_MS) return cachedJwt;
    const header = Buffer.from(JSON.stringify({ alg: "ES256", kid: keyId })).toString("base64url");
    const claims = Buffer.from(JSON.stringify({ iss: teamId, iat: Math.floor(time / 1000) })).toString("base64url");
    const signature = sign("sha256", Buffer.from(`${header}.${claims}`), { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url");
    cachedJwt = `${header}.${claims}.${signature}`;
    cachedJwtAt = time;
    return cachedJwt;
  }

  function dropDevice(device) {
    const index = state.devices.findIndex(d => d.pubkey === device.pubkey && d.apns_token === device.apns_token);
    if (index < 0) return;
    state.devices.splice(index, 1);
    state.liveActivities = (state.liveActivities || []).filter(row =>
      row.pubkey !== device.pubkey || row.deviceToken !== device.apns_token);
    markDirty();
  }

  async function send(device, delivery) {
    const privatePreview = device.preview_mode === "private";
    const ref = notificationReference(state, device.pubkey, delivery, markDirty);
    // Let the app refresh its widget with the existing alert, without a second
    // push. Alert + content-available still uses push type alert / priority 10.
    const aps = delivery.badge !== undefined ? { badge: delivery.badge, "content-available": 1 } : delivery.silent
      ? { "content-available": 1 }
      : { alert: { title: delivery.title, body: privatePreview ? "Open Trantor" : (delivery.body || delivery.project) }, sound: "default", "content-available": 1 };
    if (delivery.category) aps.category = delivery.category;
    const body = { v: 2, ref, aps, kind: delivery.kind, id: delivery.id };
    if (!privatePreview) {
      body.project = delivery.project;
      if (delivery.toolId) body.toolId = delivery.toolId;
    }
    const payload = JSON.stringify(body);
    // kind in the id: hold #5 and gate #5 are different alerts; an ask collapses on its tool id
    const collapseId = privatePreview ? ref : delivery.collapse || `${delivery.kind}-${delivery.id}`;
    try {
      const result = await transport({
        host: APNS_HOSTS[device.env] || APNS_HOSTS.production,
        path: `/3/device/${device.apns_token}`,
        headers: {
          authorization: `bearer ${jwt()}`,
          "apns-topic": device.bundle_id || defaultBundleId,
          "apns-push-type": delivery.silent ? "background" : "alert",
          "apns-priority": delivery.silent ? "5" : "10",
          "apns-collapse-id": collapseId,
        },
        body: payload,
      });
      let reason = "";
      try { reason = JSON.parse(result.body || "{}").reason || ""; } catch {}
      if (result.status === 410 || reason === "BadDeviceToken") {
        dropDevice(device);
        return;
      }
      if (result.status !== 200) {
        log(`push failed (${Number(result.status || 0)}): APNs rejected request`);
        return;
      }
      const current = state.devices.find(d => d.pubkey === device.pubkey && d.apns_token === device.apns_token);
      if (current) {
        current.last_ok = now();
        markDirty();
      }
    } catch {
      log("push failed: transport error");
    }
  }

  const badges = createNeedsYouBadges({ state, count: badgeCount, now, ...timers,
    send: (device, badge) => send(device, { kind: "needs-you", id: 0, project: "", badge, collapse: "needs-you-badge" }) });
  const refreshBadges = () => privateKey ? badges.refresh() : Promise.resolve();

  function notifyActivities(event) {
    return Promise.resolve().then(() => measureSync(diagnostics, "maintenance.notifyActivities", () => activityObserver?.(event)))
      .catch(() => { log("activity push failed: state update error"); });
  }

  async function notify(event) {
    const activityDelivery = notifyActivities(event);
    if (!privateKey) return activityDelivery;
    const delivery = clearFor(event) || alertFor(event, state);
    if (!delivery) return activityDelivery;
    const deliveries = [];
    for (const device of [...(state.devices || [])]) {
      const identity = state.identities?.[device.pubkey];
      if (!identity || identity.revoked || !canRead({ identity }, delivery.project)) continue;
      if (delivery.ownerOnly && !identity.scopes?.some(scope => scope.role === "owner" &&
        (scope.project === "*" || scope.project === delivery.project))) continue;
      if ((device.muted_projects || []).includes(delivery.project)) continue;
      if (delivery.direct && String(identity.name || "") !== String(event.toSession || "")) continue;
      deliveries.push(send(device, delivery));
    }
    await Promise.all([...deliveries, activityDelivery]);
  }

  async function sendActivity(device, token, body) {
    if (!privateKey) return { status: 503 };
    try {
      const result = await transport({
        host: APNS_HOSTS[device.env] || APNS_HOSTS.production,
        path: `/3/device/${token}`,
        headers: { authorization: `bearer ${jwt()}`,
          "apns-topic": `${device.bundle_id || defaultBundleId}.push-type.liveactivity`,
          "apns-push-type": "liveactivity", "apns-priority": "5" },
        body: JSON.stringify(body),
      });
      let invalid = result.status === 410;
      try { invalid ||= JSON.parse(result.body || "{}").reason === "BadDeviceToken"; } catch {}
      if (result.status !== 200) log("activity push failed: APNs rejected request");
      return { status: result.status, invalid };
    } catch {
      log("activity push failed: transport error");
      return { status: 503 };
    }
  }

  return { notify, notifyActivities, sendActivity, refreshBadges, close: badges.close, configured: !!privateKey,
    observeActivities: callback => { activityObserver = callback; } };
}
