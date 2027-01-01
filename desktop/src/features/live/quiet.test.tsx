// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createLiveApi } from './api';
import { LivePanel } from './LivePanel';
import { LiveRailButton } from './LiveRailButton';
import { LiveRing } from './LiveRing';
import { chatItem, parseItems, quietText, type LiveItem } from './model';
import { railGroups } from './railGroups';

const MINUTE = 60_000, NOW = new Date(2026, 11, 29, 17, 29).getTime(), SINCE = new Date(2026, 11, 29, 14, 0).getTime();
const item = (id: string, extra = {}) => parseItems([{ id, project: 'asher', title: id, kind: 'job', state: 'running', step: 'Rendering', stepNumber: 3, stepTotal: 5, progress: null, rev: 1, startedAt: SINCE - 60 * MINUTE, updatedAt: SINCE, ...extra }])[0];
const quiet = (id = 'film', extra = {}) => item(id, { quietSince: SINCE, ...extra });
const api = createLiveApi('http://hub.test', async () => ({ status: 200, body: '{"ok":true}' }));
let host: HTMLDivElement, root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(Date, 'now').mockReturnValue(NOW);
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const panel = (items: LiveItem[]) => act(async () => root.render(<LivePanel items={items} api={api} area={{ open: true, view: 'live', placement: 'side', width: 420, seen: [], dismissed: [] }} change={() => {}} close={() => {}} actions={{ send: async () => {}, draft: async () => {} }} />));
const plain = (text?: string | null) => text?.replace(/\s/g, ' ') ?? '';

it('says since when, names the day once it is another one, and an older hub without the field changes nothing', () => {
  expect(plain(quietText(quiet(), NOW))).toBe('No news since 2:00 PM');
  expect(plain(quietText(quiet(), NOW + 24 * 60 * MINUTE))).toMatch(/^No news since Dec 29, 2:00 PM$/);
  expect(quietText(item('film'), NOW)).toBe('');
  expect(quiet('film', { state: 'done' }).quietSince).toBeNull();
});
// #19542 drawing A: one headline and one meta line replace the old state line; the quiet time
// and the step now stand in the meta line under the headline.
it('the open item shows the time instead of its step, and news brings the step back', async () => {
  await panel([quiet()]);
  const step = () => plain(host.querySelector('.live-ask-meta')?.textContent);
  expect(step()).toContain('No news since 2:00 PM');
  await panel([item('film', { rev: 2 })]);
  expect(step()).toContain('Rendering');
  expect(step()).toContain('Step 3 of 5');
});
it('the ring stands still for a quiet item and turns again beside an active one, also from five on', async () => {
  const light = async (items: LiveItem[]) => { await act(async () => root.render(<LiveRing items={items} />)); return host.querySelectorAll('.live-ring-light').length; };
  expect(await light([quiet()])).toBe(0);
  expect(await light([quiet(), item('active')])).toBe(1);
  const five = Array.from({ length: 5 }, (_, i) => quiet(`q${i}`));
  expect(await light(five)).toBe(0);
  expect(await light([...five, item('active')])).toBe(1);
});
it('quiet things are under the active ones: in the overview, in the eye\'s list and between projects', async () => {
  const items = [quiet('newer-but-quiet', { startedAt: NOW }), item('active')];
  await panel(items);
  expect([...host.querySelectorAll('.live-card strong')].map(n => n.textContent)).toEqual(['active', 'newer-but-quiet']);
  expect(host.querySelector('.live-overview h2')?.textContent).toBe('1 thing being made');
  const groups = railGroups([quiet('q'), item('other', { project: 'beta' }), item('fresh', { project: 'gamma', state: 'done', endedAt: SINCE + MINUTE })]);
  expect(groups.map(g => g.project)).toEqual(['beta', 'gamma', 'asher']);
  await act(async () => root.render(<LiveRailButton items={items} expanded={false} onOpen={() => {}} />));
  await act(async () => { host.querySelector('button')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })); });
  const list = document.querySelector('[aria-label="Live items"]')!;
  expect(list.querySelector('h2')?.textContent).toBe('1 being made · 1 quiet');
  expect(plain([...list.querySelectorAll('.live-rail-info small')][1].textContent)).toBe('No news since 2:00 PM');
});
it('the chat shows an active item or the newest result before a quiet one', () => {
  const done = item('done', { state: 'done', endedAt: NOW });
  expect(chatItem([quiet(), item('active')], [])?.id).toBe('active');
  expect(chatItem([done, quiet()], [])?.id).toBe('done');
  expect(chatItem([{ ...done, seen: true }, quiet()], [])?.id).toBe('film');
});
