// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mockIPC, clearMocks } from '@tauri-apps/api/mocks';
import { SetupStep } from '../onboarding/SetupStep';
import { setupCheckApi, type SetupSnapshot } from './api';
import type { SetupApi, SetupReport } from '../../shared/api/client';
import { setSetupHint } from './hint';
// SAFETY: React reads this test-only flag to enable act flushing.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
let root: Root;
beforeEach(() => { host = document.createElement('div'); document.body.append(host); root = createRoot(host); setSetupHint(true); });
afterEach(() => { act(() => root.unmount()); host.remove(); clearMocks(); });
const report: SetupReport = { node: 'installed', npm: true, trantor: 'installed', trantorCompatible: true, trantorMinimum: '', herdr: 'installed' };
const snapshot: SetupSnapshot = { version: 1, checkedAt: 0, found: { claude: 'installed', codex: null, node: 'installed', trantor: 'installed', herdr: 'installed' }, changed: [], rows: [{ id: 'plugin', group: 'needed', state: 'missing', value: null, files: [], undo: false, problem: null }] };
const legacy: SetupApi = { check: vi.fn(async () => report), install: vi.fn(async () => ({ ok: true, cancelled: false, code: 0 })), cancel: vi.fn(async () => {}), onLine: vi.fn(async () => () => {}), hubEnsure: vi.fn<SetupApi['hubEnsure']>(async () => ({ state: 'running', detail: null, logPath: '' })) };

it('step 2 uses the doctor bridge and never installs something merely by opening', async () => {
  const calls: { command: string; args: unknown }[] = [];
  mockIPC((command, args) => { calls.push({ command, args }); return JSON.stringify(snapshot); });
  await act(async () => { root.render(<SetupStep api={legacy} report={report} onReport={() => {}} onCliInstalled={() => {}} doctorApi={setupCheckApi} />); });
  expect(host.textContent).toContain('Trantor’s add-on for Claude');
  expect(calls).toEqual([{ command: 'setup_doctor', args: { args: ['--setup', '--json'] } }]);
  expect(legacy.install).not.toHaveBeenCalled();
});

it('sends only the agreed row command and handoff value through the bridge', async () => {
  const calls: unknown[] = [];
  mockIPC((command, args) => { calls.push([command, args]); return JSON.stringify({ id: 'handoff', state: 'ok', problem: null }); });
  await setupCheckApi.change('fix', 'handoff', 'auto');
  await setupCheckApi.change('allow', 'tools');
  await setupCheckApi.change('undo', 'plugin');
  expect(calls).toEqual([
    ['setup_doctor', { args: ['--fix', 'handoff', '--value', 'auto', '--json'] }],
    ['setup_doctor', { args: ['--allow', 'tools', '--json'] }],
    ['setup_doctor', { args: ['--undo', 'plugin', '--json'] }],
  ]);
});
