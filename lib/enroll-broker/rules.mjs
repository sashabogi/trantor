// What the enrolment service grants, decided before the owner's key is touched.
import { z } from "zod";
import { SKEW_MS, verifyRequest } from "../identity.mjs";
import { signedPart } from "./client.mjs";
import { isAccountPersona } from "../account-signer.mjs";

export const DUTY_PROJECT = "trantor-duty";
/// What `trantor up` and `trantor swap` sign with in an account that has no person's key. It is no seat.
export const ACCOUNT_NAME = "crew";
export const USUAL_SEATS = [ACCOUNT_NAME, "claude", "codex", "deepseek", "gemini", "glm", "kimi", "openrouter", "qwen"];
/// Requests that reach the hub, for each name and for the whole account. The hub keeps every invite it ever made.
export const LIMITS = [{ ms: 10 * 60_000, name: 5, all: 40 }, { ms: 24 * 3_600_000, name: 40, all: 300 }];

export class Refusal extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
export const refuse = (code, message) => { throw new Refusal(code, message); };

const Request = z.strictObject({
  name: z.string().min(1).max(100),
  project: z.string().min(1).max(80),
  kind: z.string().max(40),
  pubkey: z.string().regex(/^[0-9a-f]{64}$/),
  proof: z.record(z.string().max(40), z.string().max(200)),
});

/// A name an owner may list for seats. An orchestrator's never qualifies.
export const seatName = name => /^[a-z][a-z0-9_-]{0,30}$/.test(name) && !name.endsWith("-orch") && !["hub", "person", "all"].includes(name);

export const isSwapName = name => /-swap-[0-9a-f]{8}:/.test(name);

/// "codex", its siblings "codex-2", and the name a replacement carries during a swap.
const isSeat = (persona, seats) => (isAccountPersona(persona) || seats.includes(persona.replace(/-(?:\d{1,3}|swap-[0-9a-f]{8})$/, ""))) && seatName(persona);

/// The request, when it asks for a plain seat of a listed project.
export function checkRequest(input, { projects, seats }) {
  const { success, data } = Request.safeParse(input);
  if (!success) refuse("bad-request", "send exactly name, project, kind, pubkey and proof");
  if (data.kind !== "agent") refuse("kind", "only seats are let in here, no other kind of key");
  if (!projects.includes(data.project)) refuse("project", "this service is not set up for that project");
  const [persona, project, more] = data.name.split(":");
  if (more !== undefined || project !== data.project || !isSeat(persona, seats)) refuse("name", "the name has to be <seat>:<project>, with a seat this service knows");
  return data;
}

/// Lets a request pass when it is signed with the key it names, is within the limits and was never seen before.
/// Only what passes is kept: a refused one costs no memory, and one without a good signature uses up nobody's share.
export function createAdmission(limits = LIMITS, now = Date.now) {
  const seen = new Map();
  let passed = [];
  const longest = Math.max(...limits.map(limit => limit.ms));
  return request => {
    const { ok, pubkey, nonce } = verifyRequest({ headers: request.proof, ...signedPart(request), now: now() });
    for (const [old, at] of seen) if (now() - at > 2 * SKEW_MS) seen.delete(old);
    if (!ok || pubkey !== request.pubkey || seen.has(nonce)) refuse("proof", "the request is not signed with that key, or it is an old one");
    passed = passed.filter(row => now() - row.at < longest);
    for (const { ms, name: each, all } of limits) {
      const recent = passed.filter(row => now() - row.at < ms);
      if (recent.length >= all || recent.filter(row => row.name === request.name).length >= each) refuse("rate", "too many requests, try again later");
    }
    seen.set(nonce, now());
    passed.push({ name: request.name, at: now() });
  };
}
