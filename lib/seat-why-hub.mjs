import { signedGet } from "../hooks/lib/api.mjs";
import { machineLabel } from "./machine-label.mjs";
import { hostId, readConfig } from "./project.mjs";
import { seatWhy } from "./seat-why.mjs";
import { reviveCommand } from "./seat-revival.mjs";

export async function seatWhyWithHub(project, persona, {
  get = signedGet, local = seatWhy, machine = machineLabel(readConfig()) || hostId(),
} = {}) {
  let response;
  try { response = await get(`/peers?project=${encodeURIComponent(project)}`, { project, timeoutMs: 2500 }); }
  catch { response = null; }
  const peer = response?.ok && response.json?.peers?.find(p => p.session === `${persona}:${project}`);
  if (!peer?.machine || peer.machine === machine) return local(project, persona);
  const command = reviveCommand(persona, peer.agent || persona.replace(/-\d+$/, ""), peer.machine);
  const phase = peer.phase || "";
  return {
    state: peer.online ? (phase === "parked" || /parked/i.test(peer.status || "") ? "parked" : "remote-live") : "remote-offline",
    machine: peer.machine, source: "hub", today: null,
    turnState: phase ? { phase, since: peer.phaseSince || peer.lastSeen, turn: peer.turn, card: peer.card } : null,
    why: `${persona}:${project} is registered on ${peer.machine}: ${peer.status || phase || (peer.online ? "online" : "offline")}. Local evidence is stale for this remote seat.`,
    advice: peer.online && phase !== "parked" && !/parked/i.test(peer.status || "")
      ? `Read the runner on ${peer.machine}; local logs do not describe it.`
      : `Restart this seat with \`${command}\`; a runner restart clears an unbounded park.`,
  };
}
