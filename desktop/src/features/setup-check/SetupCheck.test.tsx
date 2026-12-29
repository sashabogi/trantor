// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SetupCheck } from './SetupCheck';
import type { SetupCheckApi, SetupSnapshot, SetupRow, SetupChange } from './api';

// SAFETY: React reads this test-only flag to enable act flushing.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const row = (id: string, group: SetupRow['group'], state: SetupRow['state'] = 'missing'): SetupRow => ({ id, group, state, value: null, files: [], undo: false, problem: null });
const snapshot = (rows = [row('plugin', 'needed'), row('wake', 'needed'), row('herdr', 'needed'), row('tools', 'choice')]): SetupSnapshot => ({ version: 1, checkedAt: '2026-12-29T09:14:00Z', found: { claude: 'installed', codex: 'installed', node: 'installed', trantor: 'installed', herdr: null }, rows, changed: [] });
let host: HTMLDivElement;
let root: Root;
beforeEach(() => { host = document.createElement('div'); document.body.append(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); });
const button = (text: string, parent: ParentNode = host) => [...parent.querySelectorAll('button')].find(b => b.textContent?.trim() === text)!;
const click = async (b: HTMLButtonElement) => { expect(b).toBeTruthy(); await act(async () => { b.click(); }); };
const apiFor = (data = snapshot()): SetupCheckApi => ({
  check: vi.fn(async () => data),
  change: vi.fn<SetupCheckApi['change']>(async (action, id, value) => {
    const result: SetupChange = { id, state: action === 'undo' ? 'missing' : 'ok', problem: null };
    data.rows = data.rows.map(row => row.id === id ? { ...row, ...result, undo: action !== 'undo', value: value ?? row.value } : row);
    return result;
  }),
});
const mount = async (api: SetupCheckApi) => { await act(async () => { root.render(<SetupCheck api={api} />); }); };

it('reads without changing anything, keeps choice separate, and expands only one row', async () => {
  const api = apiFor(); await mount(api);
  expect(api.check).toHaveBeenCalledTimes(1); expect(api.change).not.toHaveBeenCalled();
  expect(host.textContent).toContain('Your choice');
  const arrows = host.querySelectorAll<HTMLButtonElement>('button[aria-expanded]');
  await click(arrows[0]); await click(arrows[1]);
  expect(host.querySelectorAll('[aria-expanded="true"]')).toHaveLength(1);
  expect(api.change).not.toHaveBeenCalled();
});

it('adds only needed rows in order, retains successes and explains one failure', async () => {
  const data = snapshot();
  const api = apiFor(data);
  api.change = vi.fn<SetupCheckApi['change']>(async (_action, id) => { const result: SetupChange = id === 'wake'
    ? { id, state: 'failed', problem: { text: 'Your Mac did not let it start.', steps: ['Open Login Items.', 'Switch on trantor-wake-nudge.'] } }
    : { id, state: 'ok', problem: null };
    data.rows = data.rows.map(row => row.id === id ? { ...row, ...result, undo: result.state === 'ok' } : row);
    return result;
  });
  vi.mocked(api.check).mockImplementation(async () => ({ ...data, rows: data.rows.map(row => row.state === 'failed' ? { ...row, state: 'missing', problem: null } : row) }));
  await mount(api); await click(button('Add these three'));
  expect(vi.mocked(api.change).mock.calls.map(c => c[1])).toEqual(['plugin', 'wake', 'herdr']);
  expect(host.querySelectorAll('[data-state="ok"]')).toHaveLength(2);
  expect(host.textContent).toContain('Switch on trantor-wake-nudge.');
  expect(button('Try again')).toBeTruthy();
});

it('stops a batch before the next row without undoing a completed row', async () => {
  let resolve!: (v: { id: string; state: 'ok'; problem: null }) => void;
  const api = apiFor(); api.change = vi.fn<SetupCheckApi['change']>(() => new Promise(r => { resolve = r; }));
  await mount(api); await click(button('Add these three'));
  await click(button('Stop'));
  vi.mocked(api.check).mockResolvedValue(snapshot([{...row('plugin', 'needed', 'ok'), undo: true}, row('wake', 'needed'), row('herdr', 'needed')]));
  await act(async () => { resolve({ id: 'plugin', state: 'ok', problem: null }); });
  expect(api.change).toHaveBeenCalledTimes(1);
  expect(host.querySelector('[data-setup-row="plugin"]')?.getAttribute('data-state')).toBe('ok');
});

it('never offers a change to a personal value and requires an explicit Allow for choice', async () => {
  const api = apiFor(snapshot([row('chats', 'good', 'own'), row('tools', 'choice')]));
  await mount(api);
  const own = host.querySelector('[data-setup-row="chats"]')!;
  expect(own.textContent).toContain('Your choice, we leave it');
  expect(own.querySelectorAll('button')).toHaveLength(1);
  await click(button('Allow'));
  expect(api.change).toHaveBeenCalledWith('allow', 'tools');
});

it('shows a check error and a working retry instead of pretending the setup is ready', async () => {
  const api = apiFor(); vi.mocked(api.check).mockRejectedValueOnce(new Error('Could not read settings'));
  await mount(api); expect(host.textContent).toContain('Could not read settings');
  await click(button('Check again')); expect(host.textContent).toContain('Needed');
  expect(api.change).not.toHaveBeenCalled();
});

it('shows the reported handoff choice and writes only the option clicked', async () => {
  const handoff = { ...row('handoff', 'good', 'ok'), value: 'ask' };
  const api = apiFor(snapshot([handoff])); await mount(api);
  expect(button('Ask me first').getAttribute('aria-pressed')).toBe('true');
  expect(api.change).not.toHaveBeenCalled();
  await click(button('By itself'));
  expect(api.change).toHaveBeenCalledWith('fix', 'handoff', 'auto');
  expect(button('By itself').getAttribute('aria-pressed')).toBe('true');
});

it('asks before an Undo that removes chat history or the session keeper', async () => {
  const api = apiFor(snapshot([{ ...row('chats', 'good', 'ok'), undo: true }]));
  await mount(api); await click(button('Undo'));
  expect(api.change).not.toHaveBeenCalled();
  expect(host.textContent).toContain('can’t be brought back');
  await click(button('Keep it')); expect(api.change).not.toHaveBeenCalled();
  await click(button('Undo')); await click(button('Undo Keep old chats longer'));
  expect(api.change).toHaveBeenCalledWith('undo', 'chats');
});

it('does not offer the needed batch when an agent and prerequisites must be installed first', async () => {
  const data = snapshot([row('agent-claude', 'agent'), row('agent-codex', 'agent'), row('node', 'needed'), row('trantor', 'needed'), row('herdr', 'needed')]);
  data.found = { claude: null, codex: null, node: null, trantor: null, herdr: null };
  const api = apiFor(data); await mount(api);
  expect(button('Add these three')).toBeUndefined();
  expect(host.textContent).toContain('Choose an agent');
  expect(button('Install', host.querySelector('[data-setup-row="trantor"]')!).disabled).toBe(true);
  expect(api.change).not.toHaveBeenCalled();
});

it('keeps the missing-needed hint quiet and lets Settings switch it off', async () => {
  const { SetupHint } = await import('./SetupCheck');
  const api = apiFor();
  await act(async () => { root.render(<><SetupCheck api={api} settings /><SetupHint onOpen={() => {}} /></>); });
  expect(host.querySelectorAll('.setup-quiet-hint')).toHaveLength(1);
  expect(host.querySelectorAll('[role="alert"]')).toHaveLength(0);
  const toggle = host.querySelector<HTMLButtonElement>('[role="switch"]')!;
  await click(toggle); expect(host.querySelectorAll('.setup-quiet-hint')).toHaveLength(0);
  await click(toggle); expect(host.querySelectorAll('.setup-quiet-hint')).toHaveLength(1);
  expect(api.change).not.toHaveBeenCalled();
});

it('offers Login Items only for a failed installed wake service', async () => {
  const missing = { ...row('wake', 'needed'), problem: { text: 'A resting agent does not wake when a message comes.', steps: [] } };
  const api = apiFor(snapshot([missing]));
  await mount(api);
  await click(host.querySelector<HTMLButtonElement>('button[aria-expanded]')!);
  expect(host.textContent).toContain(missing.problem.text);
  expect(button('Open Login Items')).toBeUndefined();
  const failed = { ...missing, state: 'failed' as const, problem: { text: missing.problem.text, steps: ['Open Login Items.', 'Switch on trantor-wake-nudge.'] } };
  await act(async () => { root.render(<SetupCheck api={apiFor(snapshot([failed]))} key="failed" />); });
  await click(host.querySelector<HTMLButtonElement>('button[aria-expanded]')!);
  expect(button('Open Login Items')).toBeTruthy();
});

it.each([1, 2])('matches the choice summary to %i visible rows', async count => {
  await mount(apiFor(snapshot([row('tools', 'choice'), ...(count === 2 ? [row('wakeFree', 'choice')] : [])])));
  const section = [...host.querySelectorAll('section')].find(item => item.querySelector('h3')?.textContent === 'Your choice')!;
  expect(section.querySelector('p')?.textContent).toBe(count === 1
    ? 'This gives agents more freedom. It is off, and Trantor has no advice here.'
    : 'These give agents more freedom. Both are off, and Trantor has no advice here.');
});
