// @vitest-environment happy-dom
import { expect, it } from 'vitest';
import { neededCount } from './hint';
import type { SetupSnapshot } from './api';
it('counts only needed rows, including failures and personal values that block setup', () => {
  // SAFETY: neededCount reads only the group and state fields supplied in this fixture.
  const data = { rows: [
    { group: 'needed', state: 'missing' }, { group: 'needed', state: 'failed' },
    { group: 'needed', state: 'ok' }, { group: 'good', state: 'missing' },
    { group: 'choice', state: 'missing' }, { group: 'needed', state: 'own' },
  ] } as SetupSnapshot;
  expect(neededCount(data)).toBe(3); expect(neededCount(null)).toBe(0);
});
