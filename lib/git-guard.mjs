import { z } from "zod";
import { sfetch } from "./signed-fetch.mjs";

const landing = z.enum(["auto", "review", "click"]);
const actions = z.strictObject({ land: landing, integrate: landing, push: z.enum(["autonomy", "click"]) });
const overrides = z.strictObject({
  orchestrator: actions.partial().optional(), mixed: actions.partial().optional(), developer: actions.partial().optional(),
});
const mode = z.enum(["orchestrator", "mixed", "developer"]);
export const gitPolicyUpdate = z.strictObject({ mode, overrides, revision: z.number().int().nonnegative() });
const storedPolicy = gitPolicyUpdate.extend({ updatedBy: z.string().nullable(), updatedAtMs: z.number().int().nonnegative().nullable() });
const policyEnvelope = storedPolicy.extend({ effective: actions.optional() });
const defaults = {
  orchestrator: { land: "auto", integrate: "auto", push: "autonomy" },
  mixed: { land: "review", integrate: "review", push: "click" },
  developer: { land: "click", integrate: "click", push: "click" },
};

export function gitPolicy(value) {
  const parsed = policyEnvelope.safeParse(value);
  const policy = parsed.success ? storedPolicy.parse({ mode: parsed.data.mode, overrides: parsed.data.overrides,
    revision: parsed.data.revision, updatedBy: parsed.data.updatedBy, updatedAtMs: parsed.data.updatedAtMs })
    : { mode: "developer", overrides: {}, revision: 0, updatedBy: null, updatedAtMs: null };
  return { ...policy, effective: { ...defaults[policy.mode], ...policy.overrides[policy.mode] } };
}

export async function readGitPolicy({ hub, project, identity, fetchImpl = sfetch }) {
  try {
    const res = await fetchImpl(`${hub}/projects/${encodeURIComponent(project)}/git-policy`, {
      signal: AbortSignal.timeout(10000),
    }, identity);
    if (!res.ok) return gitPolicy(null);
    const parsed = storedPolicy.extend({ effective: actions }).safeParse(await res.json());
    return gitPolicy(parsed.success ? storedPolicy.parse({ mode: parsed.data.mode, overrides: parsed.data.overrides,
      revision: parsed.data.revision, updatedBy: parsed.data.updatedBy, updatedAtMs: parsed.data.updatedAtMs }) : null);
  } catch {
    // A hub outage must never grant permission to change the operator's checkout.
    return gitPolicy(null);
  }
}
