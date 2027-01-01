// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import { createLiveApi } from './api';
import { LivePanel } from './LivePanel';
import { LiveRailButton } from './LiveRailButton';
import type { RingItem } from './LiveRing';
import { parseItems } from './model';
import { age, railGroups } from './railGroups';
import { readSideArea } from './sideArea';

const MINUTE = 60_000, NOW = new Date(2026, 11, 29, 16, 0).getTime();
const item = (id: string, project: string, extra = {}) => parseItems([{ id, project, title: id, kind: 'media', state: 'done', rev: 1, startedAt: NOW - 90 * MINUTE, endedAt: NOW, ...extra }])[0];
const many = (project: string, count: number, from = 0) => Array.from({ length: count }, (_, i) => item(`${project}-${i}`, project, { endedAt: NOW - (from + i) * MINUTE }));
let host: HTMLDivElement, root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const storage = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => { storage.set(key, value); } });
  vi.spyOn(Date, 'now').mockReturnValue(NOW);
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); clearMocks(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

/** A hub that answers every request and keeps what was marked. */
function hub(refuse: (id: string) => boolean = () => false, finished: RingItem[] = []) {
  const marked: string[] = [], paths: string[] = [];
  mockIPC((_command, input) => {
    // SAFETY: this fixture receives the documented hub_request IPC arguments.
    const args = input as { path: string; body: string | null };
    paths.push(args.path);
    if (args.path.startsWith('/live/finished')) return { status: 200, body: JSON.stringify({ items: finished }) };
    if (args.path !== '/live/seen') return { status: 200, body: '{"item":null}' };
    const { id } = JSON.parse(args.body!);
    if (refuse(id)) return { status: 503, body: '{}' };
    marked.push(id);
    return { status: 200, body: '{"ok":true,"seen":true}' };
  });
  return { marked, paths };
}
const list = () => document.querySelector<HTMLElement>('[aria-label="Live items"]')!;
const button = (name: string) => [...document.querySelectorAll('button')].find(b => b.getAttribute('aria-label') === name || b.textContent!.trim() === name)!;
async function openList(items: RingItem[], props: Partial<Parameters<typeof LiveRailButton>[0]> = {}) {
  await act(async () => root.render(<LiveRailButton base="http://hub.test" items={items} expanded={false} onOpen={() => {}} {...props} />));
  await act(async () => { host.querySelector('button')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })); });
}

it('puts the open project first, the others by their newest thing, and in each what is being made before the newest result', () => {
  const items = [item('old', 'alpha', { endedAt: NOW - 50 * MINUTE }), item('new', 'alpha', { endedAt: NOW - 40 * MINUTE }), item('b', 'beta', { endedAt: NOW - 30 * MINUTE }),
    item('c', 'gamma', { endedAt: NOW - MINUTE }), item('making', 'alpha', { state: 'running', endedAt: null, startedAt: NOW - 200 * MINUTE }), item('seen', 'delta', { seen: true })];
  const order = (open?: string) => railGroups(items, open).map(g => g.project);
  expect(order('beta')).toEqual(['beta', 'alpha', 'gamma']);
  expect(order()).toEqual(['alpha', 'gamma', 'beta']);
  const [first] = railGroups(items, 'alpha');
  expect([...first.running, ...first.finished].map(i => i.id)).toEqual(['making', 'new', 'old']);
});
it('says how old a thing is in a few words', () => {
  expect([0, 12, 125, 15 * 60].map(m => age(NOW - m * MINUTE, NOW))).toEqual(['now', '12 min', '2 h', '15 h']);
  expect(age(NOW - 18 * 60 * MINUTE, NOW)).toBe('yesterday');
  expect(age(NOW - 72 * 60 * MINUTE, NOW)).toBe('3 days');
});
it('shows four finished things of a project and opens its Live for the others', async () => {
  hub();
  const project = vi.fn(), open = vi.fn();
  await openList([...many('beta', 6, 1), ...many('alpha', 16, 5)], { project: 'alpha', onProject: project, onOpen: open });
  const groups = [...list().querySelectorAll('section')];
  expect(groups.map(g => g.querySelector('.live-rail-name')!.textContent)).toEqual(['alpha', 'beta']);
  expect(groups.map(g => g.querySelectorAll('.live-rail-row').length)).toEqual([4, 4]);
  expect(groups[0].querySelector('.live-rail-row')!.textContent).toBe('alpha-0Finished · 5 min');
  expect(list().querySelector('h2')!.textContent).toBe('22 unseen');
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
  expect(document.activeElement?.className).toBe('live-rail-open');
  await act(async () => button('12 more in alpha').click());
  expect(project).toHaveBeenCalledWith('alpha', true); expect(open).not.toHaveBeenCalled(); expect(list()).toBeNull();
});
const header = (project: string) => list().querySelector<HTMLButtonElement>(`section[aria-label="${project}"] h3 button`)!;
const shown = (project: string) => [...header(project).querySelectorAll('.live-rail-name, .live-rail-number')].map(n => n.textContent).join(' ');
const rowsOf = (project: string) => list().querySelectorAll(`section[aria-label="${project}"] .live-rail-row`).length;
const making = (id: string, project: string) => item(id, project, { state: 'running', endedAt: null });
it('folds a project to its name, its number and the ring of what is being made, and unfolds it again', async () => {
  hub();
  await openList([...many('alpha', 6), making('film', 'alpha'), ...many('beta', 2)]);
  expect(header('alpha').getAttribute('aria-expanded')).toBe('true'); expect(shown('alpha')).toBe('alpha');
  await act(async () => header('alpha').click());
  expect(header('alpha').getAttribute('aria-expanded')).toBe('false'); expect(shown('alpha')).toBe('alpha 7');
  expect(header('alpha').getAttribute('aria-label')).toBe('alpha, 1 being made, 6 unseen');
  expect(header('alpha').querySelector('[data-ring-piece][data-state="running"]')).not.toBeNull();
  expect([rowsOf('alpha'), rowsOf('beta')]).toEqual([0, 2]);
  expect(button('Mark all of alpha as seen')).toBeDefined(); expect(button('Seen before in alpha')).toBeUndefined();
  await act(async () => header('beta').click());
  expect(header('beta').querySelector('.live-ring')).toBeNull();
  await act(async () => header('alpha').click());
  expect(rowsOf('alpha')).toBe(5);
});
it('keeps a project folded after a restart, and a new thing only changes its number', async () => {
  hub();
  await openList([...many('alpha', 2), ...many('beta', 1)]);
  await act(async () => header('alpha').click());
  await act(async () => root.unmount()); root = createRoot(host);
  await openList([...many('alpha', 3), ...many('beta', 1)]);
  expect(shown('alpha')).toBe('alpha 3'); expect([rowsOf('alpha'), rowsOf('beta')]).toEqual([0, 1]);
});
it('arrow down lands on a header when every project is folded', async () => {
  hub(); localStorage.setItem('trantor.live.folded', '["alpha"]');
  await openList(many('alpha', 2));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
  expect(document.activeElement).toBe(header('alpha'));
});
it('keeps a project where all was seen for a day, folded and last, with a way to its library', async () => {
  const day = 24 * 60 * MINUTE, seen = (id: string, project: string, ago: number) => item(id, project, { seen: true, endedAt: NOW - ago });
  const { paths } = hub(undefined, [seen('a', 'alpha', MINUTE), seen('b', 'beta', 2 * MINUTE), seen('c', 'gamma', day - MINUTE), seen('d', 'delta', day + MINUTE)]);
  const project = vi.fn();
  await openList(many('beta', 1, 60), { project: 'alpha', onProject: project });
  expect(paths).toContain('/live/finished?limit=100');
  expect([...list().querySelectorAll('.live-rail-name')].map(h => h.textContent)).toEqual(['beta', 'alpha', 'gamma']);
  expect(header('alpha').getAttribute('aria-expanded')).toBe('false');
  await act(async () => header('alpha').click());
  await act(async () => button('Seen before in alpha').click());
  expect(project).toHaveBeenCalledWith('alpha', undefined);
});
it('the eye stays while the only thing was seen today, and opens the list', async () => {
  hub(undefined, [item('film', 'alpha', { seen: true })]);
  await act(async () => root.render(<LiveRailButton base="http://hub.test" items={[]} expanded onOpen={() => {}} />));
  expect(host.querySelector('button')!.getAttribute('aria-label')).toBe('Live: nothing new');
  await act(async () => host.querySelector('button')!.click());
  expect(list().querySelector('h2')!.textContent).toBe('Nothing new'); expect(shown('alpha')).toBe('alpha');
});
it('marks one, a project with its hidden ones, or everything, and leaves what is being made', async () => {
  const { marked } = hub();
  const items = [...many('alpha', 6), ...many('beta', 2), item('making', 'alpha', { state: 'running', endedAt: null })];
  await openList(items);
  await act(async () => button('Mark alpha-1 as seen').click());
  expect(marked).toEqual(['alpha-1']); expect(list().contains(document.activeElement)).toBe(true);
  await act(async () => button('Mark all of beta as seen').click());
  expect(marked.slice(1).sort()).toEqual(['beta-0', 'beta-1']);
  marked.length = 0;
  await act(async () => button('Mark everything as seen').click());
  expect(marked.sort()).toEqual(items.filter(i => i.state === 'done').map(i => i.id).sort());
  expect(button('Mark making as seen')).toBeUndefined();
});
it('says when the hub did not keep it', async () => {
  const { marked } = hub(id => id === 'alpha-1');
  await openList(many('alpha', 3));
  await act(async () => button('Mark all of alpha as seen').click());
  expect(marked.sort()).toEqual(['alpha-0', 'alpha-2']);
  expect(list().querySelector('[role="alert"]')!.textContent).toBe('Not all could be marked. Try again.');
});
it('shows the poster or first frame of a film, and an icon when there is neither', async () => {
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:still'); vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  const file = (id: string, type: string, extra = {}) => ({ id, type, title: id, name: id, mime: 'x/y', size: 3, sha256: id, at: 1, ...extra });
  const entries = new Map([['bare', [file('film', 'film')]], ['posted', [file('poster', 'image'), file('film', 'film', { poster: 'poster' })]], ['large', [file('film', 'film', { size: 40 * 1024 * 1024 })]], ['loud', [file('song', 'sound')]]]);
  const files: string[] = [];
  mockIPC((_command, input) => {
    // SAFETY: this fixture receives the documented hub_request IPC arguments.
    const url = new URL((input as { path: string }).path, 'http://hub.test'), id = url.searchParams.get('id') ?? '';
    if (url.pathname === '/live/item') return { status: 200, body: JSON.stringify({ item: { id, project: 'alpha', title: id, kind: 'media', state: 'done', entries: entries.get(id) } }) };
    if (url.pathname !== '/live/file') return { status: 200, body: '{}' };
    files.push(`${url.searchParams.get('item')}/${url.searchParams.get('entry')}`);
    return { status: 200, body: JSON.stringify({ data: 'YWJj', size: 3, offset: 0, sha256: url.searchParams.get('entry') }) };
  });
  await openList([...entries.keys()].map(id => item(id, 'alpha')));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  const shown = new Map([...list().querySelectorAll('.live-rail-row')].map(row => [row.querySelector('strong')!.textContent, row.querySelector('.live-rail-preview')!.firstElementChild!.tagName.toLowerCase()]));
  expect(Object.fromEntries(shown)).toEqual({ bare: 'video', posted: 'img', large: 'svg', loud: 'svg' });
  expect(files.sort()).toEqual(['bare/film', 'posted/poster']);
});
it('an answer about a result marks it seen, also when the look itself was not kept', async () => {
  let refuse = true;
  const seen = vi.fn(async (_id: string) => {});
  const api = createLiveApi('http://hub.test', async args => {
    if (args.path !== '/live/seen') return { status: 200, body: '{}' };
    if (refuse) return { status: 503, body: '{}' };
    await seen(JSON.parse(args.body!).id); return { status: 200, body: '{"ok":true,"seen":true}' };
  });
  const send = vi.fn(async () => {}), draft = vi.fn(async () => {}), done = item('done', 'alpha');
  await act(async () => root.render(<LivePanel items={[done]} api={api} area={{ ...readSideArea('alpha'), open: true }} change={() => {}} close={() => {}} actions={{ send, draft }} />));
  refuse = false;
  await act(async () => button('Looks good').click());
  // #19542 drawing A: the separate "Say what to change" draft is replaced by the one composed
  // answer, so this one approval answer carries the seen marking (retried after the hub's 503).
  expect(send).toHaveBeenCalledWith('Looks good: done'); expect(seen).toHaveBeenCalledTimes(1);
  expect(draft).not.toHaveBeenCalled();
});
it('the overview has what is being made on top and the newest result first', async () => {
  const api = createLiveApi('http://hub.test', async () => ({ status: 200, body: '{}' }));
  const items = [item('first', 'alpha', { endedAt: NOW - 9 * MINUTE }), item('making', 'alpha', { state: 'running', endedAt: null }), item('last', 'alpha', { endedAt: NOW - MINUTE, startedAt: NOW - 500 * MINUTE })];
  await act(async () => root.render(<LivePanel items={items} api={api} area={{ ...readSideArea('alpha'), open: true }} change={() => {}} close={() => {}} actions={{ send: async () => {}, draft: async () => {} }} />));
  expect([...host.querySelectorAll('.live-grid strong')].map(n => n.textContent)).toEqual(['making']);
  expect([...host.querySelectorAll('.live-finished button > span')].map(n => n.firstChild!.textContent)).toEqual(['last', 'first']);
});
