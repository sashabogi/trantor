// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ProviderAccountSection } from './ProviderAccountSection';
import type { ProviderAccountsApi, ProviderStatus } from './providerStatus';
import { chipFrom } from '../../fleet/balanceChips';

// SAFETY: React's testing flag is an extra global property, absent from the TypeScript DOM types.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('shows the installer address before install, uses own sign-in, and has no account switch', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const status: ProviderStatus = { provider: 'agy', label: 'Gemini (Antigravity)', kind: 'quota', connect: 'cli-login',
    binary: { name: 'agy', installed: false, path: null }, auth: { artifact: null, present: false, mode: null },
    state: 'not_installed', reason: 'Install Antigravity', usage: null, actions: ['recheck'] };
  const api: ProviderAccountsApi = { status: vi.fn(), login: vi.fn(), install: vi.fn(), usage: vi.fn(), verifyKey: vi.fn(), saveKey: vi.fn(), remove: vi.fn() };
  const changed = vi.fn(async () => {}), remove = vi.fn();
  const render = async () => { await act(async () => root.render(<ProviderAccountSection status={status} api={api} project="demo" busy={false} onBusy={vi.fn()} onChanged={changed} onRemove={remove} onError={vi.fn()} />)); };
  const click = async (label: string) => {
    const button = [...host.querySelectorAll('button')].find(b => b.textContent === label);
    expect(button).toBeDefined();
    await act(async () => button?.click());
  };
  try {
    await render();
    expect(host.textContent).toContain('https://antigravity.google/cli/install.sh');
    expect(api.install).not.toHaveBeenCalled();
    await click('Install');
    expect(api.install).toHaveBeenCalledWith('agy', 'demo');
    status.binary.installed = true; status.state = 'not_logged_in';
    await render(); await click('Sign in');
    expect(api.login).toHaveBeenCalledWith('agy', 'demo');
    status.auth.present = true; status.state = 'connected'; status.reason = 'Signed in; plan, quota and reset unknown.';
    await render();
    expect(host.textContent).not.toContain('Add Account');
    expect([...host.querySelectorAll('button')].some(b => b.textContent === 'Sign in')).toBe(false);
    expect(host.textContent).toContain('plan, quota and reset unknown');
    await click('View usage'); expect(api.usage).toHaveBeenCalledWith('agy', 'demo');
    await click('Remove login'); expect(remove).toHaveBeenCalledOnce();
  } finally { act(() => root.unmount()); host.remove(); }
});

it('Settings presents 5h and weekly usage with unknown values and resets kept explicit', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-29T05:48:00Z'));
  const host = document.createElement('div');
  const root = createRoot(host);
  const status: ProviderStatus = { provider: 'agy', label: 'Gemini (Antigravity)', kind: 'windows', connect: 'cli-login',
    binary: { name: 'agy', installed: true, path: '/fixture/agy' }, auth: { artifact: null, present: true, mode: 'oauth' },
    state: 'connected', reason: 'Gemini Models. Plan and account unknown.', actions: ['recheck', 'remove'],
    usage: { provider: 'agy', label: 'Gemini (Antigravity)', kind: 'windows', ok: true, low: false, plan: null, windows: [
      { name: '5h', usedPct: 0, resetsAt: '2026-12-29T10:47:50Z' },
      { name: '7d', usedPct: 0, resetsAt: '2027-01-05T05:47:50Z' },
    ] } };
  const api: ProviderAccountsApi = { status: vi.fn(), login: vi.fn(), usage: vi.fn(), verifyKey: vi.fn(), saveKey: vi.fn(), remove: vi.fn() };
  const render = async () => { await act(async () => root.render(<ProviderAccountSection status={status} api={api} project="demo" busy={false} onBusy={vi.fn()} onChanged={vi.fn()} onRemove={vi.fn()} onError={vi.fn()} />)); };
  try {
    await render();
    expect(host.textContent).toContain('0% used 4h 59m');
    expect(host.textContent).toContain('0% used 6d 23h');
    expect(host.textContent).toContain('Plan and account unknown');
    expect(host.textContent).not.toContain('Claude and GPT');
    if (!status.usage) throw new Error('usage fixture required');
    status.usage.windows = [{ name: '5h', usedPct: null, resetsAt: null }, { name: '7d', usedPct: 100, resetsAt: null }];
    status.state = 'over_quota';
    await render();
    expect(host.textContent).toContain('5h usage unknown');
    expect(host.textContent).toContain('7d 100% used');
    expect(host.textContent).toContain('reset unknown');
    expect(host.textContent).not.toContain('null%');
    status.usage.windows = [{ name: '5h', usedPct: null, resetsAt: null }, { name: '7d', usedPct: null, resetsAt: null }];
    expect(chipFrom(status.usage)?.barPct).toBeNull();
  } finally { act(() => root.unmount()); vi.useRealTimers(); }
});
