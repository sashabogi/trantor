// #17933: who may end a stored question. The measure is PERSON_ENDPOINTS in auth.mjs: an agent never speaks for
// the person, whatever its role.
import { isOrchestrator } from "./project-lead.mjs";

const AGENT_KINDS = new Set(["agent", "orch", "crew"]);

/// Without signatures nobody can be told apart. There only a session known as an agent is held back.
export function isPerson({ state, AUTH_MODE }, auth, name) {
  if (AUTH_MODE === "off") return !AGENT_KINDS.has(state.peers?.[name]?.kind);
  return !!auth?.identity && !auth.warning && auth.identity.kind === "human";
}

/// The person a question was put to, or a person with the approver right in its project. A recorder's question
/// is answered by any person who may write there.
export function maySettle(ctx, auth, { project, to }, from) {
  if (!isPerson(ctx, auth, from)) return false;
  if (ctx.AUTH_MODE === "off" || ctx.scopeAllows(auth.identity, project, to === "recorder" ? "write" : "approver")) return true;
  return !!ctx.state.capturePeople?.find(person => `person:${person.id}` === to)?.identities?.includes(auth.identity.name);
}

/// The asker takes its own question back. An orchestrator that moved a seat's question to itself did not ask it.
export function mayWithdraw(ctx, row, by) {
  if (by !== row.asker) return false;
  const asked = row.former?.[0] ?? by;
  return asked === by || !isOrchestrator(ctx, row.project, by);
}
