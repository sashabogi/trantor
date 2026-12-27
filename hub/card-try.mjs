// #17891: a card that is ready for the operator to try. An orchestrator says what to try and what to
// look for, and the card waits for the operator until they answer (routes/try-answer.mjs).
import { supersedeTries } from "./try-build.mjs";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { assertNoSecrets } from "../lib/scrub.mjs";
import { mayDirect } from "./card-rights.mjs";
import { openRequest, requestFor, settleRequest } from "./requests.mjs";

const line = max => z.string().transform(s => s.replace(/[\s\0]+/g, " ").trim()).pipe(z.string().min(1).max(max));
const tryFields = z.strictObject({ what: line(140), lookFor: line(200), build: line(40).optional() });

export const refuse = (code, error) => ({ code, error });
export function problem(error, about) {
  const { path, message } = error.issues[0];
  return `${[about, path.join(".")].filter(Boolean).join(" ")}: ${message}`;
}

/// Waiting for the operator, so nobody else is late and nothing is stale.
export const waitsForTry = card => card.status === "testing" && !!card.tryIt;

/// Null when the request does not touch the field. Runs before any field changes, so a refused
/// request changes nothing.
export function tryChange(rules, auth, input, card, status) {
  if (input.tryIt === undefined) return null;
  const by = String(auth?.identity?.name || input.by || "").slice(0, 120);
  if (!mayDirect(rules, auth, card?.project || rules.canon(String(input.project || "").slice(0, 80)), by)) {
    return refuse(403, "only the orchestrator or the operator can ask for a card to be tried");
  }
  if (card?.dispatcherRevision !== undefined) return refuse(409, "this card is run by the dispatcher, which has its own verification");
  if (input.tryIt === null) return { tryIt: null, by };
  if (status !== "testing") return refuse(409, "only a card in testing can be ready to try");
  const parsed = tryFields.safeParse(input.tryIt);
  if (!parsed.success) return refuse(400, problem(parsed.error, "tryIt"));
  if (!assertNoSecrets(Object.values(parsed.data).join("\n")).ok) {
    return refuse(400, "tryIt holds something that looks like a key or token");
  }
  return { tryIt: parsed.data, by };
}

const same = (a, b) => ["what", "lookFor", "build"].every(key => a?.[key] === b[key]);

// The stored request is what an answer is checked against; `tryIt` on the card is its copy for the boards.
function endTry(card, reason, { state, now, by }) {
  settleRequest(requestFor(state, "try", card.tryIt.id), { state: "withdrawn", outcome: { text: reason }, by, at: now() });
  delete card.tryIt;
}

/// The same words again are a repeated request, not a new question, so its id and time stay.
export function applyTry(card, change, ctx) {
  const { state, appendTaskLog, now } = ctx;
  if (!change || (change.tryIt ? same(card.tryIt, change.tryIt) : !card.tryIt)) return;
  if (card.tryIt) endTry(card, change.tryIt ? "asked again with other words" : "no longer waiting to be tried", { state, now, by: change.by });
  if (!change.tryIt) {
    appendTaskLog(card, change.by, "no longer waiting for the operator to try it");
    return;
  }
  card.tryIt = { ...change.tryIt, id: randomUUID(), by: change.by, at: now() };
  openRequest(state, { type: "try", ref: card.tryIt.id, project: card.project, card: card.id, asker: change.by, to: "owner",
    input: change.tryIt, at: card.tryIt.at });
  supersedeTries(card, ctx);
  const { what, lookFor, build } = card.tryIt;
  appendTaskLog(card, change.by, `ready to try: ${what}. Look for: ${lookFor}${build ? ` (${build})` : ""}`);
}

/// The question was about the card as it was in testing.
export function leaveTesting(card, { state, now, by }) {
  if (card.status !== "testing" && card.tryIt) endTry(card, `#${card.id} left testing`, { state, now, by });
}
