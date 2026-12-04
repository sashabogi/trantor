import { ResourceRequestSchema, ResourceClaimSchema } from './schemas.mjs';

const pathKinds = new Set(['file', 'tree']);
const resourceSchema = ResourceRequestSchema.or(ResourceClaimSchema);

// Filesystem resolution belongs to the collector; planning accepts only repository-relative keys.
export function canonicalResource(input) {
  const parsed = resourceSchema.parse(input);
  const resource = { repoId: parsed.repoId, kind: parsed.kind, key: parsed.key, mode: parsed.mode };
  if (!pathKinds.has(resource.kind)) return resource;
  if (resource.repoId === null || resource.key.startsWith('/') || resource.key.includes('\\')
    || /^[A-Za-z]:/.test(resource.key) || resource.key.includes('\0')) throw new Error('claims_invalid');
  const parts = resource.key.split('/');
  if (parts.includes('..')) throw new Error('claims_invalid');
  const key = parts.filter(part => part !== '' && part !== '.').join('/').toLowerCase();
  if (!key && resource.kind !== 'tree') throw new Error('claims_invalid');
  return { ...resource, key: key || '.' };
}

function contains(tree, path) {
  return tree === '.' || tree === path || path.startsWith(`${tree}/`);
}

function overlap(a, b) {
  if (a.repoId !== b.repoId) return false;
  if (pathKinds.has(a.kind) && pathKinds.has(b.kind)) {
    if (a.mode === 'read' && b.mode === 'read') return false;
    return a.key === b.key || (a.kind === 'tree' && contains(a.key, b.key))
      || (b.kind === 'tree' && contains(b.key, a.key));
  }
  return a.kind === b.kind && a.key === b.key;
}

export function resourcesConflict(left, right) {
  return overlap(canonicalResource(left), canonicalResource(right));
}

export function conflictingResources(requests, claims) {
  const held = claims.map(canonicalResource);
  return requests.filter(request => {
    const resource = canonicalResource(request);
    return held.some(claim => overlap(resource, claim));
  });
}
