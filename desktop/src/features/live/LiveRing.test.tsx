// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import { LiveRing, ringItems } from './LiveRing';
import { LiveRailButton } from './LiveRailButton';
import { parseItems } from './model';
import { LivePanel } from './LivePanel';
import { createLiveApi, type LiveTransport } from './api';
import { readSideArea } from './sideArea';
import { mockIPC, clearMocks } from '@tauri-apps/api/mocks';
import { HubClient, type HubEvent } from '../../shared/api/client';
import { Rail } from '../../v2/shell/Rail';

const item = (id = 'film', extra = {}) => parseItems([{ id, project: 'alpha', title: id, kind: 'job', state: 'running', progress: .4, stepNumber: 9, stepTotal: 10, rev: 1, ...extra }])[0];
let host: HTMLDivElement, root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const storage = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value); },
    removeItem: (key: string) => { storage.delete(key); },
    clear: () => storage.clear(),
    key: (index: number) => [...storage.keys()][index] ?? null,
    get length() { return storage.size; },
  });
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); clearMocks(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
it('uses actual progress, zero remains zero, unknown is dotted, steps never imply progress', async () => {
  await act(async () => root.render(<LiveRing items={[item()]} />));
  expect(host.querySelector('[data-progress]')?.getAttribute('data-progress')).toBe('0.4');
  await act(async () => root.render(<LiveRing items={[item('zero', { progress: 0 })]} />));
  expect(host.querySelector('[data-progress]')?.getAttribute('data-progress')).toBe('0');
  await act(async () => root.render(<LiveRing items={[item('unknown', { progress: null })]} />));
  expect(host.querySelector('[data-unknown="true"]')).not.toBeNull();
  expect(host.textContent).not.toContain('%');
});
it('segments two through four and returns to one ring for five without inventing an average', async () => {
  for (const n of [2, 3, 4, 5]) {
    await act(async () => root.render(<LiveRing items={Array.from({ length: n }, (_, i) => item(String(i)))} />));
    expect(host.querySelectorAll('[data-ring-piece]')).toHaveLength(n < 5 ? n : 1);
    if (n === 5) expect(host.querySelector('[data-unknown="true"]')).not.toBeNull();
  }
});
it('seen completed work disappears, running stays, and done/stopped retain their own colours', async () => {
  expect(ringItems([item('a', { state: 'done', seen: true }), item('b', { state: 'stopped', seen: true })])).toEqual([]);
  expect(ringItems([item('running', { seen: true })])).toHaveLength(1);
  await act(async () => root.render(<LiveRing items={[item('done', { state: 'done' }), item('stop', { state: 'stopped' })]} />));
  expect(host.querySelector('[data-state="done"]')).not.toBeNull();
  expect(host.querySelector('[data-state="stopped"]')).not.toBeNull();
});
it('no dead rail button; single click selects its item, multiple shows an accessible list', async () => {
  const open = vi.fn();
  await act(async () => root.render(<LiveRailButton items={[]} expanded={false} onOpen={open} />));
  expect(host.querySelector('button')).toBeNull();
  await act(async () => root.render(<LiveRailButton items={[item()]} expanded={false} onOpen={open} />));
  await act(async () => host.querySelector('button')!.click()); expect(open).toHaveBeenCalledWith(item());
  await act(async () => root.render(<LiveRailButton items={[item(), item('two', { project: 'beta' })]} expanded onOpen={open} />));
  await act(async () => host.querySelector('button')!.click());
  const list = document.querySelector('[aria-label="Live items"]'); expect(list).not.toBeNull();
  expect(list?.textContent).toContain('beta');
  await act(async () => list!.querySelector<HTMLButtonElement>('.live-rail-open')!.click()); expect(open).toHaveBeenCalledTimes(2);
});
/** A hub without a library. Only what it is told counts here, not what is read from it. */
function oldHub() {
  const transport = vi.fn(async (_args: Parameters<LiveTransport>[0]) => ({ status: 200, body: '{"ok":true}' }));
  return { transport, api: createLiveApi('http://hub.test', async args => args.method === 'GET' ? { status: 404, body: '' } : transport(args)) };
}
it('viewing a completed detail marks its revision seen, without dismissing the local card', async () => {
  const { transport, api } = oldHub(), change = vi.fn();
  const ended = item('done', { state: 'done' });
  const render = (rows = [ended]) => root.render(<LivePanel items={rows} api={api} area={{ ...readSideArea('alpha'), open: true }} change={change} close={() => {}} actions={{ send: async () => {}, draft: async () => {} }} />);
  await act(async () => render());
  expect(transport).toHaveBeenCalledWith(expect.objectContaining({ method: 'POST', path: '/live/seen', body: JSON.stringify({ project: 'alpha', id: 'done', rev: 1 }) }));
  expect(change).not.toHaveBeenCalled();
  await act(async () => render()); expect(transport).toHaveBeenCalledTimes(1);
  await act(async () => render([{ ...ended, rev: 2 }])); expect(transport).toHaveBeenCalledTimes(2);
});
it('keyboard opens the list, Escape dismisses it and restores focus without reopening', async () => {
  await act(async () => root.render(<LiveRailButton items={[item(), item('two')]} expanded={false} onOpen={() => {}} />));
  const button = host.querySelector('button')!;
  await act(async () => { button.focus(); button.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
  expect(document.querySelector('[aria-label="Live items"]')?.contains(document.activeElement)).toBe(true);
  await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
  expect(document.querySelector('[aria-label="Live items"]')).toBeNull(); expect(document.activeElement).toBe(button);
});
it('real rail is under Inbox, keeps project work rings, opens the exact item, and accepts seen from another device', async () => {
  let rows = [item('finished', { state: 'done' })];
  const paths: string[] = [];
  mockIPC((command, input) => {
    // The room's trial stays off: its ball would stand under Live.
    if (command === 'config_command') return JSON.stringify({ value: !JSON.stringify(input).includes('voice.trial') });
    // SAFETY: this fixture receives the documented hub_request IPC arguments.
    const args = input as { path?: string };
    if (args.path) paths.push(args.path);
    return { status: 200, body: JSON.stringify(args.path === '/live/settings' ? { enabled: true, phone: true, keepDays: 30 } : { items: args.path === '/live/all?unseen=1' ? rows : [] }) };
  });
  const client = new HubClient('http://hub.test'), events = new Set<(event: HubEvent) => void>(), navigate = vi.fn();
  vi.spyOn(client, 'streamEvents').mockImplementation(fn => { events.add(fn); return () => { events.delete(fn); }; });
  await act(async () => root.render(<Rail client={client} project="alpha" screen="dashboard" projects={['alpha']} live={['alpha']} states={{ alpha: 'working' }} needsYou={0} update={null} onNavigate={navigate} />));
  expect(paths).toContain('/live/all?unseen=1');
  expect(paths).not.toContain('/live/all');
  const top = host.querySelector('[data-fleet="top"]')!;
  expect([...top.querySelectorAll('button')].map(b => b.getAttribute('aria-label'))).toEqual(['Dashboard', 'Inbox', expect.stringContaining('Live:')]);
  expect(host.querySelector('[data-open-project="alpha"] .live-rail-sign')).toBeNull();
  expect(host.querySelector('[data-open-project="alpha"] [data-mark="working"]')).not.toBeNull();
  await act(async () => host.querySelector<HTMLButtonElement>('.live-rail-button')!.click());
  expect(navigate).toHaveBeenCalledWith('workspace', 'alpha');
  expect(readSideArea('alpha')).toMatchObject({ open: true, view: 'live', selected: 'finished' });
  rows = [{ ...rows[0], seen: true }];
  await act(async () => events.forEach(fn => fn({ type: 'live.updated', project: 'alpha', ts: Date.now() })));
  expect(host.querySelector('.live-rail-button')).toBeNull();
});
it('viewing a list or a hidden detail does not mark unviewed work seen', async () => {
  const { transport, api } = oldHub(), area = { ...readSideArea('alpha'), open: true };
  const render = (rows = [item('one', { state: 'done' }), item('two', { state: 'done' })]) => root.render(<LivePanel items={rows} api={api} area={area} change={() => {}} close={() => {}} actions={{ send: async () => {}, draft: async () => {} }} />);
  await act(async () => render()); expect(transport).not.toHaveBeenCalled();
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')); render([item('one', { state: 'done' })]); });
  expect(transport).not.toHaveBeenCalled();
});
it('a selected item from the rail opens its detail among older results and only marks that one seen', async () => {
  const { transport, api } = oldHub();
  await act(async () => root.render(<LivePanel items={[item('old', { state: 'done' }), item('chosen', { state: 'done' })]} api={api}
    area={{ ...readSideArea('alpha'), open: true, selected: 'chosen' }} change={() => {}} close={() => {}} actions={{ send: async () => {}, draft: async () => {} }} />));
  // #19542 drawing A: one headline — the question — and one meta line with the name; the title h2 is gone.
  expect(host.querySelector('.live-ask-meta')?.textContent).toContain('chosen');
  expect(transport).toHaveBeenCalledTimes(1);
  expect(transport.mock.calls[0]).toEqual([expect.objectContaining({ body: JSON.stringify({ project: 'alpha', id: 'chosen', rev: 1 }) })]);
});
it('loads small signed previews only while the list is open and releases their URLs on close', async () => {
  const requests: string[] = [];
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:rail-preview');
  const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  mockIPC((_command, input) => {
    // SAFETY: this fixture receives the documented hub_request IPC arguments.
    const args = input as { path: string }; if (args.path.startsWith('/live/file?')) requests.push(args.path);
    return { status: 200, body: JSON.stringify({ data: 'YWJj', size: 3, offset: 0, sha256: 'preview' }) };
  });
  const picture = { id: 'picture', type: 'image', title: 'Preview', name: 'preview.png', mime: 'image/png', size: 3, sha256: 'preview', at: 1 };
  await act(async () => root.render(<LiveRailButton base="http://hub.test" items={[item('film', { entries: [picture] })]} expanded={false} onOpen={() => {}} />));
  expect(requests).toEqual([]);
  await act(async () => host.querySelector('button')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })));
  expect(requests).toHaveLength(1); expect(requests[0]).toContain('/live/file?project=alpha');
  expect(document.querySelector('.live-rail-preview img')?.getAttribute('src')).toBe('blob:rail-preview');
  await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
  expect(revoke).toHaveBeenCalledWith('blob:rail-preview');
});

it('the Live API keeps ordinary reads compatible and sends unseen=1 only when requested', async () => {
  const paths: string[] = [];
  const api = createLiveApi('http://hub.test', async args => { paths.push(args.path); return { status: 200, body: '{"items":[]}' }; });
  await api.all(); await api.all({ unseen: true }); await api.all({ unseen: false });
  expect(paths).toEqual(['/live/all', '/live/all?unseen=1', '/live/all']);
});