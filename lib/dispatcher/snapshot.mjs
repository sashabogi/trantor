import { createHash } from 'node:crypto';
import { z } from 'zod';
import { SnapshotSchema, DecisionSchema, WorkCardSchema } from './schemas.mjs';

const unordered = new Set(['models', 'accounts', 'windows', 'machines', 'seats', 'breakers',
  'claims', 'fitness', 'acceptedDependencies', 'degraded', 'capabilities', 'efforts', 'tools',
  'credentialBindings', 'adapterVersions', 'admittedCardRevisions', 'deps', 'resources',
  'needs', 'features', 'roster', 'accountOverrides', 'qualityPriors', 'capabilityFloors',
  'exclusions', 'projects', 'eligible', 'excluded', 'estimates', 'expectedSpend', 'charges',
  'actualCharges', 'unresolvedLiability', 'producerIdentityIds', 'eventIds']);
const json = z.json();
const compare = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b));

// SAFETY: canonicalization handles validated JSON primitives, arrays and records without coercion.
/* oxlint-disable anti-slop/no-runtime-typeof */
function encode(value, field = '') {
  if (Array.isArray(value)) {
    const entries = value.map(item => ({ item, encoded: encode(item) }));
    if (unordered.has(field)) entries.sort((a, b) => {
      const aId = a.item?.id;
      const bId = b.item?.id;
      return typeof aId === 'string' && typeof bId === 'string'
        ? compare(aId, bId) || compare(a.encoded, b.encoded) : compare(a.encoded, b.encoded);
    });
    return `[${entries.map(entry => entry.encoded).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort(compare)
      .map(key => `${JSON.stringify(key)}:${encode(value[key], key)}`).join(',')}}`;
  }
  if (typeof value === 'number' && !Number.isFinite(value)) throw new TypeError('Non-finite JSON number');
  return JSON.stringify(value);
}

export function canonicalJson(value) {
  return encode(json.parse(value));
}
export function canonicalHash(value) {
  return `sha256:${createHash('sha256').update(canonicalJson(value)).digest('hex')}`;
}
export function deepFreeze(value) {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}
/* oxlint-enable anti-slop/no-runtime-typeof */

export function hashSnapshot(input) {
  const { id: _id, hash: _hash, ...snapshot } = SnapshotSchema.parse(input);
  return canonicalHash(snapshot);
}
export function createSnapshot(input) {
  const snapshot = SnapshotSchema.omit({ id: true, hash: true }).parse(input);
  const hash = canonicalHash(snapshot);
  return deepFreeze({ ...snapshot, id: `s-${hash.slice(7)}`, hash });
}
export function verifySnapshot(input) {
  const snapshot = SnapshotSchema.parse(input);
  if (hashSnapshot(snapshot) !== snapshot.hash) throw new Error('snapshot_invalid');
  return deepFreeze(snapshot);
}
export function hashDecision(input) {
  const { id: _id, ...decision } = DecisionSchema.parse(input);
  return canonicalHash(decision);
}
export function hashCards(cards) {
  return canonicalHash(z.array(WorkCardSchema).max(200).parse(cards));
}
