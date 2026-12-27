// Turns a checked request into an invite for exactly that seat.
import { readFileSync } from "node:fs";
import { steady } from "../enroll.mjs";
import { keyFile } from "../identity.mjs";
import { sfetch } from "../signed-fetch.mjs";
import { openLedger } from "./ledger.mjs";
import { checkRequest, createAdmission, isSwapName, refuse, USUAL_SEATS } from "./rules.mjs";
import { isAccountPersona } from "../account-signer.mjs";

const INVITE_SEC = 300;
// This one ends the key that holds the name when it is spent, so it is good only for the seconds a seat needs.
const REPLACE_SEC = 30;

/// Read for every request, so a rotated key needs no restart.
function ownerKey({ keys, owner }) {
  try {
    const key = JSON.parse(readFileSync(keyFile(keys, owner), "utf8"));
    if (key.privkey) return key;
  } catch {}
  return refuse("owner-key", "the service can't read its owner key");
}

function hubClient(settings, timeoutMs) {
  return async (project, path, payload) => {
    const key = ownerKey(settings), options = { redirect: "error" };
    if (payload) Object.assign(options, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
    let response, body;
    try {
      response = await steady(() => sfetch(settings.hubs[project] + path, { ...options, signal: AbortSignal.timeout(timeoutMs) }, key));
      body = await response.json();
    } catch { refuse("hub-unreachable", "the hub does not answer"); }
    if (!response.ok) refuse("hub-" + response.status, "the hub refused the service");
    return body;
  };
}

const taken = () => refuse("name-taken", "another key holds this name, and this service never let that key in. The owner can hand the name over with trantor invite --replace");

/// { enroll(input) } resolves with { name, pubkey, token, expiresAt } or throws a Refusal.
export function createIssuer(settings, { now = Date.now, timeoutMs = 4000 } = {}) {
  const projects = Object.keys(settings.hubs), seats = [...USUAL_SEATS, ...(settings.seats || [])];
  const ledger = openLedger(settings.state, settings.names), hub = hubClient(settings, timeoutMs);
  const admit = createAdmission(settings.limits, now);

  async function checkRole({ name, project, pubkey }) {
    const [{ peers }, { dutySession }] = await Promise.all([hub(project, "/peers"), hub(project, "/overseer/status")]);
    if (name === dutySession) refuse("duty", "the duty seat reads every project, so only the owner lets it in");
    const row = peers.find(peer => peer.session === name);
    if (row && (row.kind === "orch" || row.lead)) refuse("orchestrator", "this name belongs to an orchestrator");
    if (row?.pubkey && row.pubkey !== pubkey && !ledger.keys(name).includes(row.pubkey)) taken();
  }

  const invite = ({ name, project }, replace) => hub(project, "/invite",
    { scopes: [{ project, role: "write" }], kind: "agent", name, replace, ttlSec: replace ? REPLACE_SEC : INVITE_SEC });

  // The hub's own list of holders decides, not the ledger alone: the owner may have given the name to another machine.
  async function mint(request) {
    if (isAccountPersona(request.name.split(":")[0])) return { made: await invite(request, false), holders: [] };
    const ours = ledger.keys(request.name);
    if (!ours.length) return { made: await invite(request, false), holders: [] };
    const made = await invite(request, true);
    if (!Array.isArray(made.holders) || made.holders.some(holder => holder.kind !== "agent" || !ours.includes(holder.pubkey))) taken();
    if (made.holders.some(holder => holder.pubkey === request.pubkey)) refuse("known", "the hub knows this key already");
    if (!made.holders.length) return { made: await invite(request, false), holders: [] };
    return { made, holders: made.holders.map(holder => holder.pubkey) };
  }

  /// Which names no hub ever saw a key of. A hub that doesn't answer may know them, so they count as used.
  async function unusedNames() {
    const known = new Map();
    await Promise.all(projects.map(async project => {
      const rows = await hub(project, "/keys/usage").then(usage => usage.identities, () => null);
      if (rows) known.set(project, new Set(rows.map(row => row.pubkey)));
    }));
    return (name, keys) => {
      const seen = known.get(name.split(":")[1]);
      return !!seen && !keys.some(key => seen.has(key));
    };
  }

  // The name a replacement has during a swap is made up for that one time, so nobody will ask to replace it.
  async function remember({ name, pubkey }, holders) {
    if (isSwapName(name)) return;
    ledger.add(name, pubkey, { holders, unused: ledger.full(name) ? await unusedNames() : undefined });
  }

  return {
    projects,
    async enroll(input) {
      const request = checkRequest(input, { projects, seats });
      admit(request);
      await checkRole(request);
      const { made, holders } = await mint(request);
      await remember(request, holders);
      return { name: request.name, pubkey: request.pubkey, token: made.token, expiresAt: made.expiresAt };
    },
  };
}
