import { readFileSync } from 'node:fs';
import { PolicySchema } from './schemas.mjs';
import { canonicalHash, deepFreeze } from './snapshot.mjs';

export function hashPolicy(input) {
  const { hash: _hash, ...policy } = PolicySchema.parse(input);
  return canonicalHash(policy);
}
export function createPolicy(input) {
  const policy = PolicySchema.omit({ hash: true }).parse(input);
  return deepFreeze({ ...policy, hash: canonicalHash(policy) });
}
export function verifyPolicy(input) {
  const policy = PolicySchema.parse(input);
  if (hashPolicy(policy) !== policy.hash) throw new Error('policy_invalid');
  return deepFreeze(policy);
}
export function projectMode(policy, project) {
  return Object.hasOwn(policy.modeByProject, project) ? policy.modeByProject[project] : 'off';
}

export const DEFAULT_POLICY = verifyPolicy(JSON.parse(readFileSync(
  new URL('../../configs/dispatcher-policy.json', import.meta.url), 'utf8')));
const legacyRegistry = JSON.parse(readFileSync(new URL('../../engine/registry.template.json', import.meta.url), 'utf8'));
export const LEGACY_RATE_INPUTS = deepFreeze(Object.entries(legacyRegistry.models).map(([model, entry]) => ({
  model,
  rates: { usdMicrosPerMTok: Math.ceil(Math.max(entry.cost_in, entry.cost_out) * 1_000_000),
    quotaMillionthsPerMTok: null },
  rateSource: 'engine/registry.template.json:max(cost_in,cost_out); built-in seed',
  rateAsOfMs: 0,
})));
export const LEGACY_POLICY_INPUTS = deepFreeze({
  source: 'bin/advise.mjs@442ea2282f6148bb0996ceac862da19be3c09348',
  tokenEstimates: { easy: 300_000, medium: 1_500_000, hard: 6_000_000 },
  seatPreferences: {
    hard: ['codex', 'glm', 'kimi', 'deepseek', 'openrouter'],
    medium: ['kimi', 'glm', 'codex', 'deepseek', 'openrouter'],
    easy: ['deepseek', 'kimi', 'glm', 'codex', 'openrouter'],
  },
  roster: [
    { seatId: 'codex', cli: 'codex', provider: 'codex' },
    { seatId: 'kimi', cli: 'kimi', provider: 'kimi' },
    { seatId: 'deepseek', cli: 'opencode', provider: 'deepseek' },
    { seatId: 'glm', cli: 'opencode', provider: 'zai' },
    { seatId: 'openrouter', cli: 'opencode', provider: 'openrouter' },
  ],
  catalog: JSON.parse(readFileSync(new URL('../../configs/model-catalog.json', import.meta.url), 'utf8')),
  rates: LEGACY_RATE_INPUTS,
  missing: ['registered host bindings', 'bounded durations', 'success pseudo-counts'],
});
