import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canonicalResource, resourcesConflict, conflictingResources } from '../../lib/dispatcher/resources.mjs';

const file = (key, mode = 'write', repoId = 'repo') => ({ repoId, kind: 'file', key, mode });
test('repository paths detect aliases and tree boundaries while allowing shared readers', () => {
  assert.equal(resourcesConflict(file('src/A.mjs'), file('./src//a.mjs')), true);
  assert.equal(resourcesConflict(file('a', 'read'), file('a', 'read')), false);
  assert.equal(resourcesConflict(file('a'), file('a', 'write', 'other')), false);
  const tree = { ...file('src'), kind: 'tree' };
  assert.equal(resourcesConflict(tree, file('src/a')), true);
  assert.equal(resourcesConflict(tree, file('src-extra/a')), false);
  assert.equal(resourcesConflict({ ...tree, key: '.' }, file('any/file')), true);
});
test('unsafe and ambiguous path keys reject before planning', () => {
  for (const key of ['/tmp/a', '../a', 'a/../b', 'C:/a', 'a\\b', 'a\0b', '.']) {
    assert.throws(() => canonicalResource(file(key)), /claims_invalid/);
  }
  assert.throws(() => canonicalResource(file('a', 'write', null)), /claims_invalid/);
});
test('seat, service, port and individual slot keys remain exclusive for readers', () => {
  for (const kind of ['seat', 'service', 'port', 'machine-slot']) {
    const claim = { repoId: null, kind, key: 'host:1', mode: 'read' };
    assert.equal(resourcesConflict(claim, claim), true);
    assert.equal(resourcesConflict(claim, { ...claim, key: 'host:2' }), false);
  }
});
test('quarantined claims retain occupancy and the input remains unchanged', () => {
  const held = Object.freeze({ ...file('a'), id: 'claim', attemptId: 'attempt', generation: 1,
    state: 'quarantined' });
  const requests = [file('a'), file('b')];
  assert.deepEqual(conflictingResources(requests, [held]), [requests[0]]);
  assert.equal(held.state, 'quarantined');
});
